import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { backgroundRun, type HarnessEvent } from '@agents-io/protocol';
import { claudeTaskOutcome } from '@agents-io/harness-claude-code';
import { ClaudeTranscriptParser, claudeOpensTurn, modelSetBy, onceKey } from '../../src/observe/parse-claude.js';
import { fixture } from './helpers.js';

/** Every event of a fixture, line by line; `after` runs once the lines are read. */
function parse(name: string, after?: (p: ClaudeTranscriptParser) => HarnessEvent[]): HarnessEvent[] {
  const p = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk', cwd: '/home/dev/src/app', now: () => 0 });
  const lines = readFileSync(fixture(name), 'utf8').split('\n').filter(Boolean);
  const out = lines.flatMap((l) => p.line(JSON.parse(l)));
  return after ? [...out, ...after(p)] : out;
}

/** One short line per event, for whole-sequence assertions. */
function brief(e: HarnessEvent): string {
  const b = e.body;
  switch (b.t) {
    case 'turn.started':
      return `turn.started ${b.turnId} ${b.initiator}`;
    case 'turn.completed':
      return `turn.completed ${b.turnId} ${b.status}${b.error ? ` ${b.error.code}` : ''}`;
    case 'item.started':
      return `item.started ${b.item.itemId} ${b.item.type} ${b.item.title}`;
    case 'item.completed':
      return `item.completed ${b.item.itemId} ${b.item.type} ${b.item.status} ${b.item.type === 'user_message' || b.item.type === 'reasoning' ? b.item.title : (b.item.result?.preview ?? '')}`;
    case 'text.snapshot':
      return `text${b.final ? ' final' : ''}: ${b.text}`;
    case 'plan.updated':
      return `plan ${b.steps.map((s) => `${s.status}:${s.text}`).join(' | ')}`;
    case 'permission.mode':
      return `mode ${b.previous}->${b.mode} (${b.model || '-'}, ${b.trigger})`;
    case 'notice':
      return `notice ${b.code}: ${b.message}`;
    case 'usage':
      return `usage`;
    default:
      return b.t;
  }
}

describe('Claude Code transcript parser (observe-only §4.3)', () => {
  it('a typed turn: one reasoning and one text per message.id, interim and final text, a command, a plan; noise, meta and side chains give nothing', () => {
    const events = parse('typed-turn.jsonl');
    expect(events.map(brief)).toEqual([
      'turn.started o:p-0001 foreign',
      'mode ->default (-, terminal)',
      'item.completed user:u-0001:0 user_message completed Run the tests and tell me what fails',
      'item.completed reasoning:a-0001:0 reasoning completed I should run the test suite first.',
      'text: Running the tests.',
      'item.started toolu_bash1 command Bash: npm test',
      'item.completed toolu_bash1 command completed 1 failing: parses dates',
      'item.started toolu_todo1 tool TodoWrite: 2 todos',
      'plan in_progress:Fix the date parser | pending:Run the tests again',
      'item.completed toolu_todo1 tool completed Todos have been modified successfully.',
      'item.completed reasoning:a-0005:0 reasoning completed The date parser is off by one.',
      'text: One test fails: parses dates.\n\nIt is off by one day.',
      'text final: One test fails: parses dates.\n\nIt is off by one day.',
      'usage',
      'turn.completed o:p-0001 completed',
    ]);
    // Every event of the turn carries its id; timestamps come from the lines.
    expect(events.every((e) => e.turnId === 'o:p-0001')).toBe(true);
    expect(events[0]!.ts).toBe(Date.parse('2026-12-04T10:00:00.000Z'));
    // Usage: each message's last usage, summed over the turn's distinct message ids.
    const done = events.at(-1)!.body as { usage?: { usage: Record<string, number>; durationMs: number } };
    expect(done.usage).toEqual({ usage: { input_tokens: 80, output_tokens: 47 }, durationMs: 6200 });
    expect(events.find((e) => e.body.t === 'permission.mode')!.body).toMatchObject({ mode: 'default', previous: '', model: '', trigger: 'terminal' });
  });

  it('a prompt taken by the running turn is one user_message, a removed one none; a queued prompt starts its own turn; a background task and a peer start harness turns', () => {
    const events = parse('queued-background.jsonl');
    const lines = events.map(brief);
    const users = lines.filter((l) => l.includes(' user_message '));
    expect(users).toEqual([
      'item.completed user:u-0101:0 user_message completed Refactor the config loader',
      'item.completed user:u-0103:0 user_message completed also keep the old names working',
      'item.completed user:u-0105:0 user_message completed and update the docs',
    ]);
    // Background task and peer wakes are not user prompts: they emit quiet detail notices on their harness turns.
    const wakeNotices = events.filter((e) => e.body.t === 'notice' && e.level === 'detail').map((e) => `${e.turnId} ${(e.body as { message: string }).message}`);
    expect(wakeNotices).toEqual([
      'o:p-0103 a background task finished',
      'o:p-0104 a message from another agent',
    ]);
    expect(events.find((e) => e.itemId === 'user:u-0103:0')!.turnId).toBe('o:p-0101');
    expect(lines.filter((l) => l.startsWith('turn.'))).toEqual([
      'turn.started o:p-0101 foreign',
      'turn.completed o:p-0101 completed',
      'turn.started o:p-0102 foreign',
      'turn.completed o:p-0102 completed',
      'turn.started o:p-0103 harness',
      'turn.completed o:p-0103 completed',
      'turn.started o:p-0104 harness',
      'turn.completed o:p-0104 completed',
    ]);
    // A Read result shows the file without line numbers (the driven adapter's helper).
    expect(lines).toContain('item.completed toolu_read1 tool completed export const config = {};');
    expect(lines.filter((l) => l.startsWith('mode '))).toEqual([
      'mode ->acceptEdits (-, terminal)',
      'mode acceptEdits->acceptEdits (claude-test-1, terminal)',
      'mode acceptEdits->acceptEdits (claude-test-1, terminal)',
      'mode acceptEdits->acceptEdits (claude-test-1, terminal)',
    ]);
  });

  it("a peer's cross-session message is a user_message from that agent with its words, not a contentless notice (the real shape)", () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'fkpeer01', now: () => 0, peerSessionOf: (pid) => (pid === 12407 ? '0b9c1d2e-aaaa-4bbb-8ccc-1d2e3f4a5b6c' : undefined) });
    const lines = readFileSync(fixture('peer-message.jsonl'), 'utf8').split('\n').filter(Boolean);
    const events = lines.flatMap((l) => p.line(JSON.parse(l)));
    const users = events.flatMap((e) => (e.body.t === 'item.completed' && e.body.item.type === 'user_message' ? [{ turnId: e.turnId, ...e.body.item }] : []));
    expect(users.map((u) => [u.turnId, u.itemId, u.title, u.inputSummary, u.from])).toEqual([
      [
        'o:p-0501',
        'user:u-0501:0',
        'Release 26 is live on both deployments. Pins: `4b34141c` and `d2693bb`; nothing else changed. - the keeper reloaded - every executor is current',
        'Release 26 is live on both deployments.\nPins: `4b34141c` and `d2693bb`; nothing else changed.\n\n- the keeper reloaded\n- every executor is current',
        { kind: 'agent', name: 'docs-site-30', nativeId: '0b9c1d2e-aaaa-4bbb-8ccc-1d2e3f4a5b6c' },
      ],
      ['o:p-0502', 'user:u-0502:0', 'Check the release notes', undefined, undefined],
      // Taken by the running turn (a meta `queued_command`): no longer dropped.
      ['o:p-0502', 'user:u-0503:0', '收到，谢谢协调。我不再自己发构建；请把 operationId 的修复带进下一个 release。', undefined, { kind: 'agent', name: 'docs-site-30', nativeId: '0b9c1d2e-aaaa-4bbb-8ccc-1d2e3f4a5b6c' }],
      // Relayed by agents-io through a Claude Code session: the stamp's sender, not the relay's; its words without the stamp.
      ['o:p-0503', 'user:u-0504:0', 'The gate passed on the build machine.', undefined, { kind: 'agent', name: 'builder/s:7' }],
      // A person quoting the wrapper is a person's prompt.
      ['o:p-0504', 'user:u-0505:0', 'Why does this show as <cross-session-message from-name="x">hi</cross-session-message>', 'Why does this show as\n<cross-session-message from-name="x">hi</cross-session-message>', undefined],
    ]);
    // Neither the harness's preface and note nor the old contentless notice.
    const said = JSON.stringify(events);
    expect(said).not.toContain('This came from another Claude session');
    expect(said).not.toContain('Another Claude session sent a message');
    expect(said).not.toContain('a message from another agent');
    expect(events.filter((e) => e.body.t === 'turn.started').map((e) => `${e.turnId} ${(e.body as { initiator?: string }).initiator}`)).toEqual(['o:p-0501 harness', 'o:p-0502 foreign', 'o:p-0503 harness', 'o:p-0504 foreign']);
  });

  it('an interrupted tool call, an API error that ends the turn failed, a refusal, a pasted prompt unwrapped, a tightening reported within the turn, noise dropped', () => {
    const lines = parse('interrupt-error.jsonl').map(brief);
    expect(lines).toEqual([
      'turn.started o:p-0201 foreign',
      'mode ->bypassPermissions (-, terminal)',
      'item.completed user:u-0201:0 user_message completed Clean the build folder',
      'item.started toolu_rm1 command Bash: rm -rf build',
      'mode bypassPermissions->default (claude-test-1, terminal)',
      "item.completed toolu_rm1 command failed The user doesn't want to proceed with this tool use.",
      'usage',
      'turn.completed o:p-0201 interrupted',
      'turn.started o:p-0202 foreign',
      'mode default->default (claude-test-1, terminal)',
      'item.completed user:u-0203:0 user_message completed summarise this log line',
      'notice other: API Error: 500 the server had an error',
      'turn.completed o:p-0202 failed api_error',
      'turn.started o:p-0203 foreign',
      'mode default->default (claude-test-1, terminal)',
      "item.completed user:u-0204:0 user_message completed write something you should not",
      'text: I can\'t help with that.',
      "text final: I can't help with that.",
      'usage',
      "notice blocked: the reply blocked by the model's usage policy",
      'turn.completed o:p-0203 failed refusal',
    ]);
  });

  it('a question answered in the terminal completes its item; a compaction (boundary and summary) is one item and one notice, not a turn; continued-in and images', () => {
    const events = parse('compact-question.jsonl');
    const lines = events.map(brief);
    expect(lines).toContain('item.completed user:u-0301:0 user_message completed Which database should we use? [1 image]');
    expect(lines).toContain('item.started toolu_ask1 tool AskUserQuestion: Which one do you prefer?');
    expect(lines.filter((l) => l.startsWith('item.completed toolu_ask1'))).toHaveLength(1);
    // Falls back to tool_use.input.questions when toolUseResult.questions is empty.
    expect(events.find((e) => e.body.t === 'request.opened')?.body).toMatchObject({
      kind: 'question',
      questions: [
        {
          id: 'q0',
          text: 'Which one do you prefer?',
          header: 'Database',
          options: [
            { label: 'SQLite', description: 'one file' },
            { label: 'Postgres', description: 'a server' },
          ],
        },
      ],
    });
    expect(events.find((e) => e.body.t === 'session.compacted')?.body).toEqual({
      t: 'session.compacted',
      scope: 'context',
      status: 'completed',
      compactionId: 'compaction:s-0302',
      trigger: 'manual',
      preTokens: 1000,
      postTokens: 100,
    });
    const compactedWithSummary = events.filter((e) => e.body.t === 'session.compacted').at(-1)?.body;
    expect(compactedWithSummary).toMatchObject({
      t: 'session.compacted',
      scope: 'context',
      status: 'completed',
      compactionId: 'compaction:s-0302',
      preTokens: 1000,
      postTokens: 100,
      summaryChars: 108,
    });
    expect(lines.slice(-4)).toEqual([
      'item.completed compaction:s-0302:0 compaction completed ',
      'notice compacting: the conversation was compacted',
      'session.compacted',
      'notice other: compaction summary (108 chars)',
    ]);
    expect(lines.filter((l) => l.startsWith('turn.'))).toEqual(['turn.started o:p-0301 foreign', 'turn.completed o:p-0301 completed']);
    expect(events.find((e) => e.body.t === 'permission.mode')!.body).toMatchObject({ mode: 'plan' });
  });

  it('preserves full multiline prompt text in inputSummary, emits image refs without raw base64 bytes, and captures subagent toolUseResult', () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'fkmedia1', cwd: '/home/dev/src/app', now: () => 0 });
    const fullPrompt = 'First line of prompt\nSecond line with details\nThird line';
    const evs = [
      ...p.line({
        type: 'user',
        uuid: 'u-m1',
        promptId: 'pm-1',
        timestamp: '2026-12-05T10:00:00.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: fullPrompt },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' } },
          ],
        },
      }),
      ...p.line({
        type: 'assistant',
        uuid: 'a-m1',
        timestamp: '2026-12-05T10:00:01.000Z',
        message: {
          id: 'msg_m1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_img1', name: 'Read', input: { file_path: '/home/dev/src/app/diagram.png' } },
            { type: 'tool_use', id: 'toolu_sub1', name: 'Agent', input: { description: 'Audit logs', prompt: 'Check logs' } },
          ],
        },
      }),
      ...p.line({
        type: 'user',
        uuid: 'u-m2',
        timestamp: '2026-12-05T10:00:02.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_img1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'RAW_BASE64_SHOULD_NOT_CROSS' } }] },
            { type: 'tool_result', tool_use_id: 'toolu_sub1', content: '' },
          ],
        },
        toolUseResult: { content: 'Subagent finished checking logs.' },
      }),
    ];
    const serialized = JSON.stringify(evs);
    expect(serialized).not.toContain('iVBORw0KGgo');
    expect(serialized).not.toContain('RAW_BASE64_SHOULD_NOT_CROSS');

    const items = evs.filter((e) => e.body.t === 'item.completed').map((e) => (e.body as { item: { itemId: string; type: string; title: string; inputSummary?: string; media?: unknown[]; result?: { preview?: string } } }).item);
    const userItem = items.find((i) => i.type === 'user_message')!;
    expect(userItem.inputSummary).toBe(fullPrompt);
    expect(userItem.media).toEqual([{ kind: 'image', mime: 'image/png', bytes: 18, source: 'user' }]);

    const readItem = items.find((i) => i.itemId === 'toolu_img1')!;
    expect(readItem.media).toEqual([
      expect.objectContaining({ kind: 'image', mime: 'image/png', source: 'tool' }),
      expect.objectContaining({ kind: 'image', path: '/home/dev/src/app/diagram.png', source: 'read' }),
    ]);

    const subItem = items.find((i) => i.itemId === 'toolu_sub1')!;
    expect(subItem.result?.preview).toContain('Subagent finished checking logs.');
  });

  it('without turn_duration (older format): a later typed line completes the turn, tool_result lines never do, the live idle signal completes the last one', () => {
    const lines = parse('older.jsonl', (p) => p.idle()).map(brief);
    expect(lines.filter((l) => l.startsWith('turn.') || l.startsWith('text final'))).toEqual([
      'turn.started o:p-0401 foreign',
      'text final: It starts the CLI.',
      'turn.completed o:p-0401 completed',
      'turn.started o:p-0402 foreign',
      'text final: It reads the config file.',
      'turn.completed o:p-0402 completed',
    ]);
    // No idle signal while a tool is open.
    const p = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk' });
    const all = readFileSync(fixture('older.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    for (const v of all.slice(0, 5)) p.line(v);
    expect(p.idle()).toEqual([]);
    expect(p.turnOpen).toBe(true);
  });

  it('an exit or a /clear ends the open turn (ambiguous process_exited, interrupted conversation_cleared); open tools end skipped', () => {
    const all = readFileSync(fixture('typed-turn.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const cut = all.findIndex((v) => v.uuid === 'a-0003') + 1;
    const p = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk' });
    for (const v of all.slice(0, cut)) p.line(v);
    expect(p.end('process_exited').map(brief)).toEqual(['item.completed toolu_bash1 command skipped ', 'usage', 'turn.completed o:p-0001 ambiguous process_exited']);
    const q = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk' });
    for (const v of all.slice(0, cut)) q.line(v);
    expect(q.end('conversation_cleared').map(brief).at(-1)).toBe('turn.completed o:p-0001 interrupted conversation_cleared');
  });

  it('an exit after the last message ended the turn (no idle signal came, no tool open) completes it: a worker that finished is not [unfinished]', () => {
    const lines = parse('older.jsonl', (p) => p.end('process_exited')).map(brief);
    const done = lines.filter((l) => l.startsWith('turn.'));
    expect(done.at(-1)).toBe('turn.completed o:p-0402 completed');
    expect(lines.some((l) => l.includes('ambiguous'))).toBe(false);
  });

  it('is deterministic: the same lines give the same ids, and a turn read again from its start by a fresh parser gets the same ids', () => {
    expect(parse('typed-turn.jsonl')).toEqual(parse('typed-turn.jsonl'));
    const typed = (uuid: string, ids: Record<string, string>) => ({ type: 'user', promptSource: 'typed', origin: { kind: 'human' }, message: { role: 'user', content: 'hi' }, uuid, ...ids });
    const lines = [typed('u-a', { promptId: 'p-x', turnPromptId: 'tp-a' }), typed('u-b', { promptId: 'p-x', turnPromptId: 'tp-b' }), typed('u-c', {}), typed('u-d', { promptId: 'p-d' })];
    const turnIds = (from: number) => {
      const p = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk' });
      return lines.slice(from).flatMap((l) => p.line(l)).filter((e) => e.body.t === 'turn.started').map((e) => (e.body as { turnId: string }).turnId);
    };
    // turnPromptId when the line has one (promptId repeats across turns), else promptId, else the line.
    expect(turnIds(0)).toEqual(['o:tp-a', 'o:tp-b', 'o:fkfkfkfk:u-c', 'o:p-d']);
    for (let from = 1; from < lines.length; from++) expect(turnIds(from)).toEqual(turnIds(0).slice(from));
  });

  it('with turn_duration in the transcript, the idle signal never ends a turn (the line that carries the duration does)', () => {
    const all = readFileSync(fixture('typed-turn.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const p = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk' });
    // A first turn ends on its turn_duration line; the second has its answer written, the registry says idle before its turn_duration.
    for (const v of all) p.line(v);
    const second = all.filter((v) => v.uuid !== undefined && v.type !== 'system').map((v) => JSON.parse(JSON.stringify(v).replaceAll('p-0001', 'p-0002').replace(/"uuid":"([^"]+)"/, '"uuid":"$1-2"').replaceAll('toolu_', 'toolu_2_')));
    for (const v of second) p.line(v);
    expect(p.idle()).toEqual([]);
    expect(p.turnOpen).toBe(true);
    const done = p.line({ type: 'system', subtype: 'turn_duration', durationMs: 900, uuid: 's-2', timestamp: '2026-12-04T10:02:00.000Z' });
    expect(done.at(-1)!.body).toMatchObject({ t: 'turn.completed', turnId: 'o:p-0002', status: 'completed', usage: { durationMs: 900 } });
  });

  it('a server tool (web search) completes from its result in the same assistant message; a prompt from an accepted suggestion is the person\'s', () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk' });
    const events = [
      { type: 'user', promptId: 'p-s', promptSource: 'suggestion_accepted', message: { role: 'user', content: 'yes, look it up' }, uuid: 'u-s' },
      {
        type: 'assistant',
        uuid: 'a-s',
        message: {
          id: 'msg_s',
          model: 'claude-test-1',
          content: [
            { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'release notes' } },
            { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', title: 'a', url: 'https://example.invalid/a' }, { type: 'web_search_result', title: 'b', url: 'https://example.invalid/b' }] },
            { type: 'server_tool_use', id: 'srvtoolu_2', name: 'web_search', input: { query: 'more' } },
            { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_2', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } },
          ],
          stop_reason: 'end_turn',
        },
      },
    ].flatMap((l) => p.line(l));
    expect(events.map(brief)).toEqual([
      'turn.started o:p-s foreign',
      'item.completed user:u-s:0 user_message completed yes, look it up',
      expect.stringMatching(/^item\.started srvtoolu_1 /),
      'item.completed srvtoolu_1 ' + (events.find((e) => e.itemId === 'srvtoolu_1')!.body as { item: { type: string } }).item.type + ' completed 2 results',
      expect.stringMatching(/^item\.started srvtoolu_2 /),
      'item.completed srvtoolu_2 ' + (events.find((e) => e.itemId === 'srvtoolu_2')!.body as { item: { type: string } }).item.type + ' failed max_uses_exceeded',
    ]);
  });

  it('knows which lines open a turn (for the opening window)', () => {
    const all = readFileSync(fixture('queued-background.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(all.filter(claudeOpensTurn).map((v) => v.uuid)).toEqual(['u-0101', 'u-0105', 'u-0106', 'u-0107']);
  });

  it('interim text.snapshot between tool calls carries only that assistant message, never repeating earlier paragraphs', () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'fkrepeat', cwd: '/home/dev/src/app', now: () => 0 });
    const events = [
      { type: 'user', uuid: 'u1', promptId: 'p-rep', message: { role: 'user', content: 'Inspect and fix' } },
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Step one.' }] } },
      { type: 'assistant', uuid: 'a2', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      { type: 'assistant', uuid: 'a3', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Step two.' }] } },
      { type: 'assistant', uuid: 'a4', message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'pwd' } }] } },
      { type: 'user', uuid: 'u3', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: '/app' }] } },
      { type: 'assistant', uuid: 'a5', message: { id: 'm3', role: 'assistant', content: [{ type: 'text', text: 'All done.' }], stop_reason: 'end_turn' } },
      { type: 'system', subtype: 'turn_duration', durationMs: 1200, uuid: 's1' },
    ].flatMap((l) => p.line(l));

    const snaps = events.filter((e) => e.body.t === 'text.snapshot');
    expect(snaps.map((e) => e.body)).toEqual([
      { t: 'text.snapshot', text: 'Step one.', final: false },
      { t: 'text.snapshot', text: 'Step two.', final: false },
      { t: 'text.snapshot', text: 'All done.', final: false },
      { t: 'text.snapshot', text: 'All done.', final: true },
    ]);
    // Equal-length interim messages in the same turn must have distinct onceKeys.
    expect(onceKey(snaps[0]!)).not.toBe(onceKey(snaps[1]!));
    // A system-reminder-only user line emits nothing, and an inline system-reminder is stripped from a real prompt.
    const p2 = new ClaudeTranscriptParser({ fileKey: 'k1' });
    expect(p2.line({ type: 'user', uuid: 'u-rem-1', message: { role: 'user', content: '<system-reminder>internal note</system-reminder>' } })).toEqual([]);
    const mixed = p2.line({ type: 'user', uuid: 'u-rem-2', message: { role: 'user', content: '<system-reminder>internal note</system-reminder>\nCheck build status' } });
    expect(mixed.find((e) => e.body.t === 'item.completed' && e.body.item.type === 'user_message')?.body).toMatchObject({ item: { title: 'Check build status' } });
  });

  it("names the model that wrote each reply, step and thought (the message's own, kept across a fallback; never a person's)", () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'fkmodel1', cwd: '/home/dev/src/app', now: () => 0 });
    const events = [
      { type: 'user', uuid: 'u1', promptId: 'p-model', message: { role: 'user', content: 'Look and answer' } },
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: 'Look first.' }, { type: 'text', text: 'Looking.' }] } },
      // another message (a refusal fallback, say) flushes the first: what the first wrote keeps its model
      { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', model: 'claude-sonnet-4-5-20250929', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      { type: 'assistant', uuid: 'a3', message: { id: 'm3', role: 'assistant', model: 'claude-sonnet-4-5-20250929', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' } },
      { type: 'system', subtype: 'turn_duration', durationMs: 1200, uuid: 's1' },
    ].flatMap((l) => p.line(l));
    const said = events.flatMap((e) => {
      const b = e.body;
      if (b.t === 'text.snapshot') return [`text${b.final ? ' final' : ''} ${b.text} ${b.model ?? '-'}`];
      if (b.t === 'item.started' || b.t === 'item.completed') return [`${b.t} ${b.item.type} ${b.item.model ?? '-'}`];
      return [];
    });
    expect(said).toEqual([
      'item.completed user_message -',
      'item.completed reasoning claude-opus-5-5',
      'text Looking. claude-opus-5-5',
      'item.started command claude-sonnet-4-5-20250929',
      'item.completed command claude-sonnet-4-5-20250929',
      'text Done. claude-sonnet-4-5-20250929',
      'text final Done. claude-sonnet-4-5-20250929',
    ]);
  });

  it('reports latest non-synthetic assistant context occupancy (never turn sum, never guessed limit)', () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'fkctx', cwd: '/home/dev/src/app', now: () => 1764830000000 });
    const events = [
      { type: 'user', uuid: 'u1', promptId: 'p-ctx', message: { role: 'user', content: 'Check context' } },
      {
        type: 'assistant',
        uuid: 'a1',
        message: {
          id: 'm1',
          model: 'claude-test-1',
          usage: { input_tokens: 1000, cache_creation_input_tokens: 500, cache_read_input_tokens: 2000, output_tokens: 50 },
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }],
        },
      },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      {
        type: 'assistant',
        uuid: 'a2',
        message: {
          id: 'm2',
          model: 'claude-test-1',
          usage: { input_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 4500, output_tokens: 80 },
          content: [{ type: 'text', text: 'Done.' }],
          stop_reason: 'end_turn',
        },
      },
      {
        type: 'assistant',
        uuid: 'a3',
        message: {
          id: 'm3',
          model: '<synthetic>',
          usage: { input_tokens: 99999 },
          content: [{ type: 'text', text: 'ignored synthetic' }],
        },
      },
      { type: 'system', subtype: 'turn_duration', durationMs: 900, uuid: 's1' },
    ].flatMap((l) => p.line(l));

    const usageEv = events.find((e) => e.body.t === 'usage')!.body as { context?: { used: number; limit?: number; updatedAt?: number } };
    // Latest non-synthetic message (m2): 200 + 300 + 4500 = 5000 (not m1+m2 sum 8500, and ignoring <synthetic> 99999).
    expect(usageEv.context).toEqual({ used: 5000, updatedAt: 1764830000000 });
    expect(usageEv.context).not.toHaveProperty('limit');

    // Explicit [1m] model suffix reports limit: 1_000_000 without guessing unmarked models.
    const p1m = new ClaudeTranscriptParser({ fileKey: 'fk1m', cwd: '/home/dev/src/app', now: () => 1764830000000 });
    const ev1m = [
      { type: 'user', uuid: 'u1m', promptId: 'p-1m', message: { role: 'user', content: 'Check 1m' } },
      {
        type: 'assistant',
        uuid: 'a1m',
        message: {
          id: 'm1m',
          model: 'claude-test-1[1m]',
          usage: { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 40 },
          content: [{ type: 'text', text: 'Ok.' }],
          stop_reason: 'end_turn',
        },
      },
      { type: 'system', subtype: 'turn_duration', durationMs: 200, uuid: 's1m' },
    ].flatMap((l) => p1m.line(l));
    const u1m = ev1m.find((e) => e.body.t === 'usage')!.body as { context?: { used: number; limit?: number; limitSource?: string } };
    expect(u1m.context).toEqual({ used: 10000, limit: 1000000, limitSource: 'model', updatedAt: 1764830000000 });

    // A later unmarked model call must NOT inherit an earlier [1m] limit.
    const pSwitch = new ClaudeTranscriptParser({ fileKey: 'fksw', cwd: '/home/dev/src/app', now: () => 1764830000000 });
    const evSw = [
      { type: 'user', uuid: 'us1', promptId: 'p-sw', message: { role: 'user', content: 'Switch' } },
      {
        type: 'assistant',
        uuid: 'as1',
        message: {
          id: 'ms1',
          model: 'claude-test-1[1m]',
          usage: { input_tokens: 1000 },
          content: [{ type: 'tool_use', id: 'ts1', name: 'Bash', input: { command: 'ls' } }],
        },
      },
      { type: 'user', uuid: 'us2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ts1', content: 'ok' }] } },
      {
        type: 'assistant',
        uuid: 'as2',
        message: {
          id: 'ms2',
          model: 'claude-test-2',
          usage: { input_tokens: 500 },
          content: [{ type: 'text', text: 'Done.' }],
          stop_reason: 'end_turn',
        },
      },
      { type: 'system', subtype: 'turn_duration', durationMs: 200, uuid: 'ss1' },
    ].flatMap((l) => pSwitch.line(l));
    const uSw = evSw.find((e) => e.body.t === 'usage')!.body as { context?: { used: number; limit?: number } };
    expect(uSw.context).toEqual({ used: 500, updatedAt: 1764830000000 });
    expect(uSw.context).not.toHaveProperty('limit');
  });

  it('extracts file/read item.detail (structuredPatch + input fallback) and emits per-turn diff.updated #SI-4', () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'filetest', cwd: '/home/dev/repo', now: () => 1000 });
    const events = [
      { type: 'user', uuid: 'u1', promptId: 'p-files', message: { role: 'user', content: 'Update files' } },
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'rd1', name: 'Read', input: { file_path: '/home/dev/repo/src/app.ts' } }] } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'rd1', content: 'const x = 1;' }] } },
      { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', id: 'wr1', name: 'Write', input: { file_path: '/home/dev/repo/src/new.ts', content: 'a\nb\n' } }] } },
      { type: 'user', uuid: 'u3', toolUseResult: { type: 'create', filePath: '/home/dev/repo/src/new.ts', content: 'a\nb\n', structuredPatch: [] }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'wr1', content: 'ok' }] } },
      { type: 'assistant', uuid: 'a3', message: { id: 'm3', role: 'assistant', content: [{ type: 'tool_use', id: 'ed1', name: 'Edit', input: { file_path: '/home/dev/repo/src/app.ts', old_string: 'const x = 1;', new_string: 'const x = 2;\nconst y = 3;' } }] } },
      { type: 'user', uuid: 'u4', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ed1', content: 'ok' }] } },
      { type: 'assistant', uuid: 'a4', message: { id: 'm4', role: 'assistant', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' } },
      { type: 'system', subtype: 'turn_duration', durationMs: 500, uuid: 's1' },
    ].flatMap((l) => p.line(l));

    const doneById = (id: string) =>
      events.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === id)?.body as { item: { detail?: unknown } };
    expect(doneById('rd1').item.detail).toEqual({ kind: 'read', files: [{ path: 'src/app.ts', op: 'read' }] });
    expect(doneById('wr1').item.detail).toEqual({ kind: 'file', files: [{ path: 'src/new.ts', op: 'create', added: 2, removed: 0 }] });
    expect(doneById('ed1').item.detail).toEqual({ kind: 'file', files: [{ path: 'src/app.ts', op: 'edit', added: 2, removed: 1 }] });

    const diffs = events.filter((e) => e.body.t === 'diff.updated');
    expect(diffs.map((e) => e.body)).toEqual([
      { t: 'diff.updated', files: [{ path: 'src/new.ts', added: 2, removed: 0 }] },
      {
        t: 'diff.updated',
        files: [
          { path: 'src/new.ts', added: 2, removed: 0 },
          { path: 'src/app.ts', added: 2, removed: 1 },
        ],
      },
    ]);
    expect(onceKey(diffs[0]!)).toBeDefined();
    expect(onceKey(diffs[0]!)).not.toBe(onceKey(diffs[1]!));
  });

  it('emits structured request.opened + request.resolved (human/terminal) when AskUserQuestion completes, with deterministic onceKey', () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'asktest1', cwd: '/home/dev/repo', now: () => 2000 });
    const events = [
      { type: 'user', uuid: 'u1', promptId: 'p-ask', message: { role: 'user', content: 'Help me choose' } },
      {
        type: 'assistant',
        uuid: 'a1',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_ask_9',
              name: 'AskUserQuestion',
              input: {
                questions: [
                  {
                    question: 'Which cache backend?',
                    header: 'Cache',
                    options: [
                      { label: 'Redis', description: 'In-memory' },
                      { label: 'SQLite', description: 'Embedded' },
                    ],
                    multiSelect: false,
                  },
                ],
              },
            },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u2',
        toolUseResult: {
          questions: [
            {
              question: 'Which cache backend?',
              header: 'Cache',
              options: [
                { label: 'Redis', description: 'In-memory' },
                { label: 'SQLite', description: 'Embedded' },
              ],
            },
          ],
          answers: { 'Which cache backend?': 'SQLite' },
        },
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_ask_9', content: 'Your questions have been answered: "Which cache backend?"="SQLite".' }],
        },
      },
      { type: 'assistant', uuid: 'a2', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Using SQLite.' }], stop_reason: 'end_turn' } },
      { type: 'system', subtype: 'turn_duration', durationMs: 300, uuid: 's1' },
    ].flatMap((l) => p.line(l));

    const opened = events.find((e) => e.body.t === 'request.opened')!;
    const resolved = events.find((e) => e.body.t === 'request.resolved')!;
    expect(opened.body).toMatchObject({
      t: 'request.opened',
      requestId: 'q:asktest1:toolu_ask_9',
      kind: 'question',
      title: 'Which cache backend?',
      questions: [
        {
          id: 'q0',
          text: 'Which cache backend?',
          header: 'Cache',
          options: [
            { label: 'Redis', description: 'In-memory' },
            { label: 'SQLite', description: 'Embedded' },
          ],
        },
      ],
      allowedDecisions: [],
    });
    expect(resolved.body).toEqual({
      t: 'request.resolved',
      requestId: 'q:asktest1:toolu_ask_9',
      decision: { kind: 'answer', answers: { q0: 'SQLite' } },
      by: { kind: 'human', where: 'terminal' },
    });
    expect(onceKey(opened)).toBe('request.opened:q:asktest1:toolu_ask_9');
    expect(onceKey(resolved)).toBe('request.resolved:q:asktest1:toolu_ask_9');
  });
});

describe('Claude pane API failure evidence', () => {
  const failure = {
    type: 'assistant', uuid: 'bad', isApiErrorMessage: true, apiErrorStatus: 400,
    message: { id: 'bad', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'API Error: 400 example' }] },
  };
  const answer = { type: 'assistant', uuid: 'answer', message: { id: 'answer', model: 'test', stop_reason: 'end_turn', content: failure.message.content } };
  function started() {
    const parser = new ClaudeTranscriptParser({ fileKey: 'test' });
    parser.line({ type: 'user', uuid: 'prompt', message: { role: 'user', content: 'test' } });
    return parser;
  }

  it.each([429, 500, 529, undefined])('does not infer a 400 from text for status %s', status => {
    const parser = started();
    parser.line({ ...failure, apiErrorStatus: status });
    expect(parser.idleFailureId).toBeUndefined();
    expect(parser.idle()).toEqual([]);
    parser.line(answer);
    expect(parser.idle().map(brief)).toContain('turn.completed o:test:prompt completed');
  });

  it('cancels stale idle evidence on retry or resumed work', () => {
    const retrying = started();
    retrying.line({ ...failure, retryable: true });
    expect(retrying.idleFailureId).toBeUndefined();
    for (const resumed of [{ type: 'system', subtype: 'api_retry' }, { ...answer, message: { ...answer.message, stop_reason: null } }]) {
      const parser = started();
      parser.line(failure);
      expect(parser.idleFailureId).toBe('bad');
      expect(parser.idle()).toEqual([]);
      parser.line(resumed);
      expect(parser.confirmIdleFailure('bad')).toEqual([]);
      parser.line(answer);
      expect(parser.idle().map(brief)).toContain('turn.completed o:test:prompt completed');
    }
  });

  it('keeps an open tool and its recoverable error out of idle failure detection', () => {
    const parser = started();
    parser.line({ type: 'assistant', uuid: 'call', message: { id: 'call', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Read', id: 'read', input: { file_path: 'missing' } }] } });
    parser.line(failure);
    expect(parser.confirmIdleFailure('bad')).toEqual([]);
    parser.line({ type: 'user', uuid: 'tool', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read', is_error: true, content: 'API Error: 400' }] } });
    expect(parser.confirmIdleFailure('bad')).toEqual([]);
    parser.line(answer);
    expect(parser.idle().map(brief)).toContain('turn.completed o:test:prompt completed');
  });
});

describe('a model set with /model in its terminal is read back from its answer', () => {
  const line = (content: string, uuid: string) => ({ type: 'user', message: { role: 'user', content }, uuid, timestamp: '2026-12-12T00:00:00.000Z', sessionId: 's', cwd: '/home/dev', isSidechain: false });
  it('takes the id Claude Code says it set (also with its window marker and "saved as your default"), never a label with a blank', () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk', cwd: '/home/dev', now: () => 0 });
    p.line({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'hi' }] }, uuid: 'a1', timestamp: '2026-12-12T00:00:00.000Z', isSidechain: false });
    expect(p.modelId).toBe('claude-opus-5-5');
    p.line(line('<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>gemini-4-neon[1m]</command-args>', 'u1'));
    p.line(line('<local-command-stdout>Set model to `gemini-4-neon[1m]` and saved as your default for new sessions</local-command-stdout>', 'u2'));
    expect(modelSetBy(line('<local-command-stdout>Set model to `gemini-4-neon[1m]`</local-command-stdout>', 'u3'))).toBe('gemini-4-neon[1m]');
    expect(p.modelId).toBe('gemini-4-neon[1m]');
    // An alias's label is no model id: what runs stays as the transcript last said it.
    p.line(line('<local-command-stdout>Set model to `Opus 5.5` and saved as your default for new sessions</local-command-stdout>', 'u4'));
    expect(p.modelId).toBe('gemini-4-neon[1m]');
    // Read before where reading starts (a reopen) too.
    const q = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk', cwd: '/home/dev', now: () => 0 });
    q.prime(line('<local-command-stdout>Set model to `\u001b[1mglm-5.1\u001b[22m`</local-command-stdout>', 'u5'));
    expect(q.modelId).toBe('glm-5.1');
  });
});

describe('background command completion via in-turn attachment and TaskStop', () => {
  const launchEvents = (p: ClaudeTranscriptParser, callId: string, jobId: string) => [
    ...p.line({ type: 'user', uuid: 'u1', promptId: 'p1', message: { role: 'user', content: 'run check' } }),
    ...p.line({
      type: 'assistant',
      uuid: 'a1',
      message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: 'sleep 30' } }], stop_reason: 'tool_use' },
    }),
    ...p.line({
      type: 'user',
      uuid: 'u2',
      promptId: 'p1',
      toolUseResult: { backgroundTaskId: jobId },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: callId, content: `Command did not complete within its 20s timeout and was moved to the background (ID: ${jobId}).` }],
      },
    }),
  ];

  it('closes a background command when task-notification arrives as an in-turn queued_command attachment', () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'fkbgatt1', cwd: '/home/dev', now: () => 100 });
    const launched = launchEvents(p, 'call_bg_1', 'b5pmtmr3q');
    expect(launched.some((e) => backgroundRun(e)?.run === 'running' && backgroundRun(e)?.agentId === 'b5pmtmr3q')).toBe(true);
    expect(p.runningSubagents.size).toBe(1);

    const ended = p.line({
      type: 'attachment',
      uuid: 'att1',
      attachment: {
        type: 'queued_command',
        commandMode: 'task-notification',
        origin: { kind: 'task-notification', producer: 'session-task' },
        prompt: '<task-notification>\n<task-id>b5pmtmr3q</task-id>\n<tool-use-id>call_bg_1</tool-use-id>\n<status>completed</status>\n<summary>Background command completed (exit code 0)</summary>\n</task-notification>',
      },
    });
    expect(ended).toHaveLength(1);
    expect(ended[0]!.body.t).toBe('item.completed');
    expect(backgroundRun(ended[0]!)).toEqual({
      itemId: 'call_bg_1',
      turnId: 'o:p1',
      agentId: 'b5pmtmr3q',
      run: 'completed',
      kind: 'command',
    });
    expect(p.runningSubagents.size).toBe(0);
  });

  it('closes a background command as killed when TaskStop succeeds and ignores failed TaskStop', () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'fkbgstp1', cwd: '/home/dev', now: () => 200 });
    launchEvents(p, 'call_bg_2', 'bgvb011ty');
    expect(p.runningSubagents.size).toBe(1);

    // Failed TaskStop leaves the background job running.
    p.line({
      type: 'assistant',
      uuid: 'a2',
      message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', id: 'call_stop_err', name: 'TaskStop', input: { task_id: 'bgvb011ty' } }], stop_reason: 'tool_use' },
    });
    const failedStop = p.line({
      type: 'user',
      uuid: 'u3',
      promptId: 'p1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_stop_err', is_error: true, content: 'error stopping task' }] },
    });
    expect(failedStop.some((e) => backgroundRun(e)?.run === 'killed')).toBe(false);
    expect(p.runningSubagents.size).toBe(1);

    // Successful TaskStop closes the background job as killed in its original turn.
    p.line({
      type: 'assistant',
      uuid: 'a3',
      message: { id: 'm3', role: 'assistant', content: [{ type: 'tool_use', id: 'call_stop_ok', name: 'TaskStop', input: { task_id: 'bgvb011ty' } }], stop_reason: 'tool_use' },
    });
    const stopped = p.line({
      type: 'user',
      uuid: 'u4',
      promptId: 'p1',
      toolUseResult: { task_id: 'bgvb011ty', task_type: 'local_bash', message: 'Successfully stopped task: bgvb011ty' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_stop_ok', content: '{"message":"Successfully stopped task: bgvb011ty"}' }] },
    });
    const bgEnd = stopped.find((e) => e.itemId === 'call_bg_2');
    expect(bgEnd).toBeDefined();
    expect(backgroundRun(bgEnd!)).toEqual({
      itemId: 'call_bg_2',
      turnId: 'o:p1',
      agentId: 'bgvb011ty',
      run: 'killed',
      kind: 'command',
    });
    expect(p.runningSubagents.size).toBe(0);
  });

  it('recovers task outcome from in-turn queued_command task-notification attachments in claudeTaskOutcome', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-task-outcome-'));
    try {
      const file = join(dir, 'session.jsonl');
      writeFileSync(
        file,
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'queued_command',
            commandMode: 'task-notification',
            origin: { kind: 'task-notification' },
            prompt: '<task-notification><task-id>b5pmtmr3q</task-id><tool-use-id>call_att_1</tool-use-id><status>completed</status></task-notification>',
          },
        }) + '\n',
      );
      expect(await claudeTaskOutcome(file, 'call_att_1')).toBe('completed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
