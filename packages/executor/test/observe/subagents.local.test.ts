import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readClaudeItemDiffFile, readClaudeItemFullFile } from '@agents-io/harness-claude-code';
import { TaskReceipts } from '../../src/task-receipts.js';
import { readCodexItemFullFile } from '@agents-io/harness-codex';
import { ITEM_FULL_LIMITS, pageItemChildren, pageItemFull, type HarnessEvent, type ItemSummary } from '@agents-io/protocol';
import { readAgyItemFullFile } from '../../src/observe/item-full.js';
import { ClaudeTranscriptParser, onceKey } from '../../src/observe/parse-claude.js';
import { readItemChildren, SubagentWatch } from '../../src/observe/subagents.js';
import { tmp } from './helpers.js';

const jsonl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
const ts = (s: number) => new Date(Date.UTC(2026, 11, 10, 12, 0, s)).toISOString();

const LONG_OUTPUT = Array.from({ length: 400 }, (_, i) => `line ${i} of the test output`).join('\n');
const LONG_THINKING = `I should look at the parser first. ${'Reasoning about the date code. '.repeat(80)}`;
const REPORT = `Found it: the parser is off by one day. ${'Detail. '.repeat(200)}`.trim();

/** A Claude Code session with a foreground subagent, a background one, a workflow, a long command and a long thought. */
function claudeSession() {
  const dir = tmp();
  const main = join(dir, 'sess-1.jsonl');
  const sub = join(dir, 'sess-1', 'subagents');
  mkdirSync(join(sub, 'workflows', 'wf_run1'), { recursive: true });
  mkdirSync(join(dir, 'sess-1', 'workflows'), { recursive: true });
  const u = (uuid: string, s: number, content: unknown, extra: Record<string, unknown> = {}) => ({ type: 'user', uuid, timestamp: ts(s), message: { role: 'user', content }, ...extra });
  const a = (uuid: string, s: number, id: string, content: unknown[], extra: Record<string, unknown> = {}) => ({
    type: 'assistant',
    uuid,
    timestamp: ts(s),
    message: { id, role: 'assistant', model: 'model-a', content, stop_reason: null },
    ...extra,
  });
  writeFileSync(
    main,
    jsonl([
      u('u1', 0, 'Find the date bug', { promptId: 'p1' }),
      a('a1', 1, 'm1', [{ type: 'thinking', thinking: LONG_THINKING }]),
      a('a2', 2, 'm1', [{ type: 'tool_use', id: 'toolu_A', name: 'Agent', input: { description: 'Look at the parser', prompt: 'Read src/date.ts and find the bug', subagent_type: 'Explore' } }]),
      u('u2', 9, [{ type: 'tool_result', tool_use_id: 'toolu_A', content: [{ type: 'text', text: REPORT }] }], {
        toolUseResult: { status: 'completed', agentId: 'agent1', agentType: 'Explore', resolvedModel: 'model-b', totalDurationMs: 7000, totalTokens: 1234, totalToolUseCount: 2, content: [{ type: 'text', text: REPORT }] },
      }),
      a('a3', 10, 'm2', [{ type: 'tool_use', id: 'toolu_B', name: 'Bash', input: { command: 'npm test -- --reporter verbose' } }]),
      u('u3', 11, [{ type: 'tool_result', tool_use_id: 'toolu_B', content: LONG_OUTPUT }]),
      a('a4', 12, 'm3', [{ type: 'tool_use', id: 'toolu_C', name: 'Agent', input: { description: 'Watch CI', prompt: 'Wait for CI', run_in_background: true } }]),
      u('u4', 13, [{ type: 'tool_result', tool_use_id: 'toolu_C', content: 'Async agent launched' }], { toolUseResult: { status: 'async_launched', agentId: 'agent2', isAsync: true } }),
      a('a5', 14, 'm4', [{ type: 'tool_use', id: 'toolu_W', name: 'Workflow', input: { script: "export const meta = { name: 'survey', description: 'Survey the repos' }" } }]),
      u('u5', 15, [{ type: 'tool_result', tool_use_id: 'toolu_W', content: 'launched' }], { toolUseResult: { status: 'async_launched', runId: 'wf_run1', summary: 'Survey the repos' } }),
      a('a6', 16, 'm5', [{ type: 'text', text: 'Working on it.' }], {}),
      { type: 'system', subtype: 'turn_duration', durationMs: 16000, timestamp: ts(16) },
      u('u6', 30, '<task-notification>\n<task-id>t1</task-id>\n<tool-use-id>toolu_C</tool-use-id>\n<status>completed</status>\n<summary>CI is green</summary>\n<result>All 42 checks passed.</result>\n</task-notification>', {
        origin: { kind: 'task-notification' },
        promptId: 'p2',
      }),
    ]),
  );
  const s = (uuid: string, n: number, type: string, content: unknown, id = `sm${n}`) => ({
    type,
    uuid,
    isSidechain: true,
    agentId: 'agent1',
    timestamp: ts(n),
    message: type === 'assistant' ? { id, role: 'assistant', model: 'model-b', content } : { role: 'user', content },
  });
  writeFileSync(
    join(sub, 'agent-agent1.jsonl'),
    jsonl([
      s('s1', 2, 'user', 'Read src/date.ts and find the bug'),
      s('s2', 3, 'assistant', [{ type: 'tool_use', id: 'toolu_s1', name: 'Read', input: { file_path: '/repo/src/date.ts' } }]),
      s('s3', 4, 'user', [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'export const parse = () => 1;' }]),
      s('s4', 5, 'assistant', [{ type: 'tool_use', id: 'toolu_s2', name: 'Grep', input: { pattern: 'parse' } }]),
      s('s5', 6, 'user', [{ type: 'tool_result', tool_use_id: 'toolu_s2', content: LONG_OUTPUT }]),
      s('s6', 8, 'assistant', [{ type: 'text', text: 'The parser is off by one day.' }]),
    ]),
  );
  writeFileSync(join(sub, 'agent-agent1.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Look at the parser', toolUseId: 'toolu_A', finished: true }));
  const wf = join(sub, 'workflows', 'wf_run1');
  writeFileSync(join(wf, 'journal.jsonl'), jsonl([{ type: 'launched' }, { type: 'started', agentId: 'w1', label: 'repo-a', phase: 'Survey' }, { type: 'result', agentId: 'w1', result: 'repo-a is fine' }, { type: 'started', agentId: 'w2', label: 'repo-b', phase: 'Survey' }]));
  writeFileSync(join(wf, 'agent-w1.meta.json'), JSON.stringify({ agentType: 'workflow-subagent', description: 'repo-a', workflowPhase: 'Survey' }));
  writeFileSync(join(wf, 'agent-w1.jsonl'), jsonl([{ ...s('w1a', 20, 'user', 'Survey repo-a'), agentId: 'w1' }, { ...s('w1b', 21, 'assistant', [{ type: 'tool_use', id: 'toolu_w1', name: 'Bash', input: { command: 'git log -1' } }]), agentId: 'w1' }]));
  writeFileSync(join(wf, 'agent-w2.meta.json'), JSON.stringify({ agentType: 'workflow-subagent', description: 'repo-b', workflowPhase: 'Survey' }));
  writeFileSync(join(wf, 'agent-w2.jsonl'), jsonl([{ ...s('w2a', 22, 'user', 'Survey repo-b'), agentId: 'w2' }]));
  return { dir, main, sub };
}

function parseAll(path: string): HarnessEvent[] {
  const p = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk', cwd: '/repo', now: () => 0 });
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => p.line(JSON.parse(l)));
}

const items = (events: HarnessEvent[], id: string) =>
  events.filter((e) => (e.body.t === 'item.started' || e.body.t === 'item.completed') && (e.body as { item: ItemSummary }).item.itemId === id).map((e) => ({ t: e.body.t, turnId: e.turnId, item: (e.body as { item: ItemSummary }).item }));

describe('subagents of an observed Claude Code session (item.subagent)', () => {
  it('keeps signed tool ids addressable from launch through the receipt, including paged child calls', async () => {
    const root = tmp();
    const main = join(root, 'run.jsonl');
    const dir = join(root, 'run', 'subagents');
    mkdirSync(dir, { recursive: true });
    const key = (raw: string) => 'item-' + createHash('sha256').update(raw).digest('hex');
    const raw = 'call__' + 'z'.repeat(10000);
    const id = key(raw);
    const prompt = 'Check all rows. '.repeat(180);
    const report = 'Complete <ok> & &lt; '.repeat(1100).trim();
    const text = report.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const user = (uuid: string, content: unknown, fields = {}) => ({ type: 'user', timestamp: ts(1), uuid, message: { role: 'user', content }, ...fields });
    const reply = (uuid: string, block: unknown) => ({ type: 'assistant', timestamp: ts(2), uuid, message: { role: 'assistant', model: 'model', id: uuid, content: [block] } });
    const result = (call: string, content: string) => [{ type: 'tool_result', tool_use_id: call, content }];
    const notice = '<task-notification><task-id>worker</task-id><tool-use-id>' + raw +
      '</tool-use-id><status>completed</status><result>' + text + '</result></task-notification>';
    writeFileSync(main, jsonl([
      user('begin', 'check', { promptId: 'start' }),
      reply('call', { type: 'tool_use', id: raw, name: 'Agent', input: { description: 'check', prompt, run_in_background: true } }),
      user('launch', result(raw, 'launched'), { toolUseResult: { isAsync: true, agentId: 'worker' } }),
      reply('waiting', { type: 'text', text: 'Waiting' }),
      { type: 'system', subtype: 'turn_duration', durationMs: 1300, timestamp: ts(3) },
      { ...user('replay', notice, { origin: { kind: 'task-notification' } }), type: 'api-request-blob' },
    ]));
    const child = [user('child', prompt), ...Array.from({ length: 57 }, (_, i) => {
      const signed = raw + '-' + i;
      return [reply('tool' + i, { type: 'tool_use', id: signed, name: 'Bash', input: { command: 'echo ' + i } }),
        user('out' + i, result(signed, 'output ' + i + LONG_OUTPUT))];
    }).flat(), reply('end', { type: 'text', text: report })];
    writeFileSync(join(dir, 'agent-worker.jsonl'), jsonl(child.map(row => ({ ...row, isSidechain: true }))));
    writeFileSync(join(dir, 'agent-worker.meta.json'), JSON.stringify({ toolUseId: raw, finished: true }));
    const steps = () => readItemChildren('claude-code', main, id, () => undefined, undefined, true);
    expect((await steps()).outcome).toBeUndefined();
    appendFileSync(main, jsonl([user('receipt', notice, { origin: { kind: 'task-notification' } }), user('quote', notice.replace('completed', 'failed'))]));
    const events = parseAll(main);
    const tracker = new TaskReceipts();
    const receipts = events.map((e, i) => tracker.observe({ gen: 1, esid: 'run' }, i + 1, e)).filter(Boolean);
    expect(receipts).toHaveLength(1);
    expect(items(events, id).map(e => e.item.status)).toEqual(['running', 'completed', 'completed']);
    expect(items(events, id).at(-1)!.item.detail).toMatchObject({ run: 'completed', report: { cut: true } });
    const record = await steps();
    expect(record).toMatchObject({ found: true, running: false, outcome: 'completed', words: report });
    const tail = pageItemChildren({ sessionKey: 's', itemId: id }, record, undefined, 40);
    expect(tail).toMatchObject({ outcome: 'completed', calls: 57 });
    expect(tail.offset).toBeGreaterThan(0);
    expect(record.items.filter(i => i.type === 'command').map(i => i.itemId)).toEqual(Array.from({ length: 57 }, (_, i) => key(raw + '-' + i)));
    expect(record.items.filter(i => i.type === 'agent_message').map(i => i.result?.preview).join('')).toBe(report);
    expect(await readClaudeItemFullFile(main, { itemId: id })).toMatchObject({ input: prompt, result: report });
    expect(await readClaudeItemFullFile(main, { itemId: key(raw + '-42') })).toMatchObject({ input: 'echo 42', result: 'output 42' + LONG_OUTPUT });
    expect((await readClaudeItemFullFile(main, { itemId: key(raw + '-99') })).found).toBe(false);
  });

  it('finds the same signed write in a transcript by compact item id and by path', async () => {
    const raw = 'x'.repeat(900);
    const id = 'item-' + createHash('sha256').update(raw).digest('hex');
    const main = join(tmp(), 'run.jsonl');
    const path = '/repo/test.ts';
    writeFileSync(main, jsonl([
      { type: 'user', cwd: '/repo', uuid: 'p', message: { role: 'user', content: 'write' } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: raw, name: 'Write', input: { file_path: path, content: 'ok' } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: raw, content: 'written' }] } },
    ]));
    expect((await readClaudeItemDiffFile(main, { itemId: id })).files).toHaveLength(1);
    expect((await readClaudeItemDiffFile(main, { path })).entries?.[0]?.itemId).toBe(id);
  });

  it('a subagent call carries its detail: what it was asked at the start, its figures and report at the end', () => {
    const { main } = claudeSession();
    const ev = parseAll(main);
    const [started, done] = items(ev, 'toolu_A');
    expect(started!.item.detail).toMatchObject({ kind: 'subagent', agentType: 'Explore', description: 'Look at the parser', prompt: { text: 'Read src/date.ts and find the bug' } });
    expect(done!.item.detail).toMatchObject({ kind: 'subagent', agentId: 'agent1', model: 'model-b', stats: { durationMs: 7000, tokens: 1234, toolUses: 2 } });
    const report = (done!.item.detail as { report?: { text: string } }).report!.text;
    expect(report.startsWith('Found it')).toBe(true);
    expect(done!.item.full?.result).toBe(Buffer.byteLength(REPORT, 'utf8'));
  });

  it('a background subagent runs on after its call and ends at its notification, in the turn it was launched in', () => {
    const { main } = claudeSession();
    const ev = parseAll(main);
    const c = items(ev, 'toolu_C');
    expect(c[1]!.item.detail).toMatchObject({ background: true, run: 'running', agentId: 'agent2' });
    const end = c[2]!;
    expect(end.t).toBe('item.completed');
    expect(end.turnId).toBe(c[1]!.turnId);
    expect(end.item.detail).toMatchObject({ background: true, run: 'completed', report: { text: 'All 42 checks passed.' } });
    expect(onceKey(ev.find((e) => e.body.t === 'item.completed' && (e.body.item.detail as { run?: string })?.run === 'completed')!)).toBe('item.completed:toolu_C:completed');
  });

  it('a workflow is a subagent item named by its script, its run id its agent id', () => {
    const { main } = claudeSession();
    const w = items(parseAll(main), 'toolu_W');
    expect(w[0]!.item).toMatchObject({ type: 'subagent', title: 'Workflow: survey' });
    expect(w[1]!.item.detail).toMatchObject({ kind: 'subagent', agentType: 'workflow', agentId: 'wf_run1', background: true, run: 'running' });
  });

  it('a long output and a long thought say what was cut and how large the whole is', () => {
    const { main } = claudeSession();
    const ev = parseAll(main);
    const b = items(ev, 'toolu_B')[1]!.item;
    expect(b.result?.truncated).toBe(true);
    expect(b.full?.result).toBe(Buffer.byteLength(LONG_OUTPUT, 'utf8'));
    const r = items(ev, 'reasoning:a1:0')[0]!.item;
    expect(r.result?.truncated).toBe(true);
    expect(r.full?.text).toBe(Buffer.byteLength(LONG_THINKING.trim(), 'utf8'));
  });
});

describe('session.item.full: the whole of an item from its transcript', () => {
  it('reads a call output and input, a thought, a prompt and a subagent call of its own', async () => {
    const { main } = claudeSession();
    expect(await readClaudeItemFullFile(main, { itemId: 'toolu_B' })).toEqual({ found: true, input: 'npm test -- --reporter verbose', result: LONG_OUTPUT });
    expect((await readClaudeItemFullFile(main, { itemId: 'reasoning:a1:0' })).text).toBe(LONG_THINKING);
    expect((await readClaudeItemFullFile(main, { itemId: 'user:u1:0' })).input).toBe('Find the date bug');
    const agent = await readClaudeItemFullFile(main, { itemId: 'toolu_A' });
    expect(agent.input).toBe('Read src/date.ts and find the bug');
    expect(agent.result).toBe(REPORT);
    // a subagent's own call, from its transcript beside the session's
    expect((await readClaudeItemFullFile(main, { itemId: 'toolu_s2' })).result).toBe(LONG_OUTPUT);
    expect(await readClaudeItemFullFile(main, { itemId: 'toolu_nope' })).toEqual({ found: false });
  });

  it('pages a whole text, never inside a surrogate pair', () => {
    const base = { sessionKey: 's', itemId: 'i', part: 'result' as const };
    const p1 = pageItemFull(base, 'abcdef', 0, 4);
    expect(p1).toMatchObject({ available: true, text: 'abcd', offset: 0, total: 6, next: 4 });
    expect(pageItemFull(base, 'abcdef', 4, 4)).toMatchObject({ text: 'ef', offset: 4 });
    expect(pageItemFull(base, 'abcdef', 4, 4).next).toBeUndefined();
    const emoji = 'ab😀cd';
    const cut = pageItemFull(base, emoji, 0, 3);
    expect(cut.text).toBe('ab');
    expect(pageItemFull(base, emoji, cut.next!, 10).text).toBe('😀cd');
    expect(pageItemFull(base, undefined)).toMatchObject({ available: false, reason: 'no_content' });
    expect(pageItemFull(base, 'x'.repeat(ITEM_FULL_LIMITS.maxSourceChars + 5)).cut).toBe(true);
  });

  it('reads a Codex rollout item and an agy step by their ids', async () => {
    const dir = tmp();
    const rollout = join(dir, 'rollout.jsonl');
    writeFileSync(
      rollout,
      jsonl([
        { type: 'session_meta', payload: { id: 'thread-1', cwd: '/repo' } },
        { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'cmd-1', command: ['bash', '-lc', 'npm test'], aggregated_output: LONG_OUTPUT, exit_code: 0 } } },
        { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Reasoning', id: 'r-1', summary_text: ['First.', 'Second.'] } } },
      ]),
    );
    expect(await readCodexItemFullFile(rollout, { itemId: 'cmd-1' })).toEqual({ found: true, input: 'bash -lc npm test', result: LONG_OUTPUT });
    expect((await readCodexItemFullFile(rollout, { itemId: 'r-1' })).text).toBe('First.\n\nSecond.');

    const agy = join(dir, 'transcript.jsonl');
    writeFileSync(
      agy,
      jsonl([
        { step_index: 0, type: 'USER_INPUT', content: 'List the files' },
        { step_index: 1, type: 'PLANNER_RESPONSE', thinking: LONG_THINKING, tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls -la', toolSummary: 'list' } }] },
        { step_index: 2, type: 'GENERIC', content: LONG_OUTPUT },
      ]),
    );
    expect(await readAgyItemFullFile(agy, { itemId: 'ag:fk:s1:t0' })).toEqual({ found: true, input: 'ls -la', result: LONG_OUTPUT });
    expect((await readAgyItemFullFile(agy, { itemId: 'ag:fk:s1:think' })).text).toBe(LONG_THINKING);
    expect((await readAgyItemFullFile(agy, { itemId: 'user:fk:s0' })).input).toBe('List the files');
  });

  it('a reply cut in the transcript reads whole from transcript_full.jsonl beside it, by the id the observer names it (#aio-agy-full-reply)', async () => {
    const dir = tmp();
    const cutReply = 'Here is the change:\n```ts\nexport const answer = 1;\n<truncated 4096 bytes>';
    const fullReply = 'Here is the change:\n```ts\nexport const answer = 1;\nexport const explanation = "the rest of the reply, past where the cut transcript stopped it.";\n```\n';
    writeFileSync(
      join(dir, 'transcript.jsonl'),
      jsonl([
        { step_index: 0, type: 'USER_INPUT', content: 'Add the constant' },
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: cutReply, truncated_fields: ['content'] },
      ]),
    );
    writeFileSync(
      join(dir, 'transcript_full.jsonl'),
      jsonl([
        { step_index: 0, type: 'USER_INPUT', content: 'Add the constant' },
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: fullReply },
      ]),
    );
    const cutPath = join(dir, 'transcript.jsonl');
    // The observer names the reply by its `res` id when the transcript cut it (`agyReplyFullItemId`).
    expect(await readAgyItemFullFile(cutPath, { itemId: 'ag:fk:s1:res' })).toEqual({ found: true, result: fullReply });
  });
});

describe('session.item.children: a subagent own conversation', () => {
  const none = () => undefined;

  it('a subagent call reads as its own steps and its last words', async () => {
    const { main } = claudeSession();
    const r = await readItemChildren('claude-code', main, 'toolu_A', none);
    expect(r.found).toBe(true);
    expect(r.running).toBe(false);
    expect(r.items.map((i) => [i.itemId, i.type, i.status])).toEqual([
      ['toolu_s1', 'tool', 'completed'],
      ['toolu_s2', 'tool', 'completed'],
    ]);
    expect(r.words).toBe('The parser is off by one day.');
    const page = pageItemChildren({ sessionKey: 's', itemId: 'toolu_A' }, r, undefined, 1);
    expect(page).toMatchObject({ total: 2, offset: 1 });
    expect(page.items.map((i) => i.itemId)).toEqual(['toolu_s2']);
  });

  it('a workflow reads as its agents, each a subagent read again by its own id', async () => {
    const { main } = claudeSession();
    const wf = await readItemChildren('claude-code', main, 'toolu_W', none);
    expect(wf.items.map((i) => [i.itemId, i.title, i.status])).toEqual([
      ['subagent:w1', 'repo-a', 'completed'],
      ['subagent:w2', 'repo-b', 'running'],
    ]);
    expect(wf.items[0]!.detail).toMatchObject({ kind: 'subagent', agentId: 'w1', report: { text: 'repo-a is fine' } });
    expect(wf.running).toBe(true);
    const w1 = await readItemChildren('claude-code', main, 'subagent:w1', none);
    expect(w1.items.map((i) => i.itemId)).toEqual(['toolu_w1']);
  });

  it('interleaves an opt-in child transcript with its calls without counting replies as tools', async () => {
    const { main } = claudeSession();
    const child = await readItemChildren('claude-code', main, 'toolu_A', none, undefined, true);
    expect(child.items.map(it => it.type)).toEqual(['user_message', 'tool', 'tool', 'agent_message']);
    expect(child.items[0]!.inputSummary ?? child.items[0]!.title).toContain('Read src/date.ts');
    expect(child.items[3]!.result?.preview).toBe(child.words);
    expect(pageItemChildren({ sessionKey: 's', itemId: 'toolu_A' }, child, undefined, 2)).toMatchObject({ total: 4, offset: 2, calls: 2 });
  });

  it('splits large transcript messages at character boundaries and invalidates cached pages after a rewrite', async () => {
    const { main, sub } = claudeSession();
    const path = join(sub, 'agent-agent1.jsonl');
    const source = readFileSync(path, 'utf8');
    const long = 'a'.repeat(8191) + '🍏' + '复'.repeat(10000);
    writeFileSync(path, source.replace('The parser is off by one day.', long));
    const read = () => readItemChildren('claude-code', main, 'toolu_A', none, undefined, true);
    const rows = (await read()).items.filter(i => i.type === 'agent_message');
    expect(rows).toHaveLength(3);
    expect(rows[0]!.result?.preview.length).toBe(8191);
    expect(rows[1]!.continuationOf).toBe(rows[0]!.itemId);
    expect(rows.map(i => i.result!.preview).join('')).toBe(long);
    expect((await read()).items.length).toBe(6);
    writeFileSync(path, source);
    expect((await read()).items.length).toBe(4);
  });

  it('keeps phase order, replaces a failed attempt and ends a workflow on its reported outcome', async () => {
    const { main, sub, dir } = claudeSession();
    const path = join(dir, 'sess-1', 'workflows', 'wf_run1.json');
    const journal = join(sub, 'workflows', 'wf_run1', 'journal.jsonl');
    const phases = [{ title: 'Survey' }, { title: 'Review' }, { title: 'Release' }];
    writeFileSync(path, JSON.stringify({ status: 'running', phases }));
    writeFileSync(journal, jsonl([
      { type: 'started', agentId: 'w1', key: 'lane' },
      { type: 'failed', agentId: 'w1', error: 'expired' },
      { type: 'started', agentId: 'w2', key: 'lane' },
      { type: 'started', agentId: 'w3', label: 'Check', phase: 'Review' },
      { type: 'result', agentId: 'w2', result: 'fixed' },
      { type: 'failed', agentId: 'w3', error: 'review failed' },
    ]));
    const wf = await readItemChildren('claude-code', main, 'toolu_W', none);
    expect(wf.workflow).toMatchObject({ status: 'running', phases: ['Survey', 'Review', 'Release'] });
    expect(wf.running).toBe(true);
    expect(wf.items).toMatchObject([
      { itemId: 'subagent:w2', status: 'completed', detail: { phase: 'Survey', attempt: 2 } },
      { itemId: 'subagent:w3', status: 'failed', detail: { phase: 'Review' }, result: { preview: 'review failed', isError: true } },
    ]);
    writeFileSync(path, JSON.stringify({ status: 'failed', error: 'review failed', phases }));
    const out: HarnessEvent[] = [];
    const w = new SubagentWatch({ kind: 'claude-code', transcript: () => main, find: () => undefined, emit: events => out.push(...events) });
    const item: ItemSummary = { itemId: 'toolu_W', type: 'subagent', title: 'Survey', status: 'completed', detail: { kind: 'subagent', agentType: 'workflow', agentId: 'wf_run1', background: true, run: 'running' } };
    w.saw({ ts: Date.now(), itemId: 'toolu_W', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'item.completed', item } });
    w.poll();
    expect(out[0]?.body).toMatchObject({ t: 'item.completed', item: { detail: { run: 'failed' }, result: { preview: 'review failed', isError: true } } });
    expect(w.size).toBe(0);
  });

  it('an unknown item has none', async () => {
    const { main } = claudeSession();
    expect(await readItemChildren('claude-code', main, 'toolu_B', none)).toMatchObject({ found: false, items: [] });
  });
});

/** A running subagent's record as Claude Code writes it: its thinking blocks mostly without words (a signature only), one redacted, the last still alone. */
function thinkingSubagent() {
  const dir = tmp();
  const main = join(dir, 'sess-2.jsonl');
  const sub = join(dir, 'sess-2', 'subagents');
  mkdirSync(sub, { recursive: true });
  writeFileSync(
    main,
    jsonl([
      { type: 'user', uuid: 'u1', timestamp: ts(0), promptId: 'p1', message: { role: 'user', content: 'Check the build' } },
      { type: 'assistant', uuid: 'a1', timestamp: ts(1), message: { id: 'm1', role: 'assistant', model: 'model-a', content: [{ type: 'tool_use', id: 'toolu_T', name: 'Agent', input: { description: 'Check the build', prompt: 'Run the build', subagent_type: 'general-purpose' } }], stop_reason: null } },
    ]),
  );
  const line = (uuid: string, n: number, type: string, content: unknown, id?: string) => ({
    type,
    uuid,
    isSidechain: true,
    agentId: 'agentT',
    timestamp: ts(n),
    message: type === 'assistant' ? { id, role: 'assistant', model: 'model-b', content, stop_reason: null } : { role: 'user', content },
  });
  const thinking = { type: 'thinking', thinking: '', signature: 'sig' };
  writeFileSync(
    join(sub, 'agent-agentT.jsonl'),
    jsonl([
      line('t1', 2, 'user', 'Run the build'),
      line('t2', 3, 'assistant', [thinking], 'tm1'),
      line('t3', 3, 'assistant', [{ type: 'tool_use', id: 'toolu_t1', name: 'Read', input: { file_path: '/repo/package.json' } }], 'tm1'),
      line('t4', 4, 'user', [{ type: 'tool_result', tool_use_id: 'toolu_t1', content: '{}' }]),
      line('t5', 5, 'assistant', [{ type: 'redacted_thinking', data: 'opaque' }], 'tm2'),
      line('t6', 5, 'assistant', [{ type: 'tool_use', id: 'toolu_t2', name: 'Bash', input: { command: 'npm run build' } }], 'tm2'),
      line('t7', 6, 'user', [{ type: 'tool_result', tool_use_id: 'toolu_t2', content: 'built' }]),
      line('t8', 7, 'assistant', [thinking], 'tm3'),
    ]),
  );
  writeFileSync(join(sub, 'agent-agentT.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Check the build', toolUseId: 'toolu_T' }));
  return { main };
}

describe('a subagent thinking is never one of its calls', () => {
  it('its children carry its thinking, but only its calls are counted', async () => {
    const { main } = thinkingSubagent();
    const r = await readItemChildren('claude-code', main, 'toolu_T', () => undefined);
    expect(r.items.map((i) => [i.itemId.startsWith('reasoning:') ? 'reasoning' : i.itemId, i.type])).toEqual([
      ['reasoning', 'reasoning'],
      ['toolu_t1', 'tool'],
      ['reasoning', 'reasoning'],
      ['toolu_t2', 'command'],
      ['reasoning', 'reasoning'],
    ]);
    expect(r.items.filter((i) => i.type === 'reasoning').map((i) => i.title)).toEqual(['thinking', 'thinking', 'thinking']);
    expect(pageItemChildren({ sessionKey: 's', itemId: 'toolu_T' }, r)).toMatchObject({ total: 5, calls: 2 });
    expect(pageItemChildren({ sessionKey: 's', itemId: 'toolu_T' }, r, undefined, 1)).toMatchObject({ total: 5, calls: 2, offset: 4 });
  });

  it('its progress says its last call and counts only calls while it thinks', () => {
    const { main } = thinkingSubagent();
    const out: HarnessEvent[] = [];
    const now = Date.parse(ts(8));
    const w = new SubagentWatch({ kind: 'claude-code', transcript: () => main, find: () => undefined, emit: (e) => out.push(...e), now: () => now });
    const item: ItemSummary = { itemId: 'toolu_T', type: 'subagent', title: 'Agent(general-purpose): Check the build', status: 'running' };
    w.saw({ ts: Date.parse(ts(1)), turnId: 'o:p1', itemId: 'toolu_T', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'item.started', item } });
    w.poll();
    const p = out.find((e) => e.body.t === 'item.progress');
    expect(p?.body).toMatchObject({ t: 'item.progress', itemId: 'toolu_T', steps: 2, text: 'Bash: npm run build' });
  });
});

describe('SubagentWatch: what a running subagent does now', () => {
  it('says its latest step, its calls and how long it ran, as passing progress on its item', () => {
    const { main } = claudeSession();
    const out: HarnessEvent[] = [];
    let now = Date.parse(ts(9));
    const w = new SubagentWatch({ kind: 'claude-code', transcript: () => main, find: () => undefined, emit: (e) => out.push(...e), now: () => now });
    const item: ItemSummary = { itemId: 'toolu_A', type: 'subagent', title: 'Agent(Explore): Look at the parser', status: 'running' };
    w.saw({ ts: Date.parse(ts(2)), turnId: 'o:p1', itemId: 'toolu_A', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'item.started', item } });
    expect(w.size).toBe(1);
    w.poll();
    now += 5000;
    w.poll();
    const p = out.find((e) => e.body.t === 'item.progress');
    expect(p).toMatchObject({ durability: 'ephemeral', itemId: 'toolu_A', turnId: 'o:p1', body: { t: 'item.progress', itemId: 'toolu_A', steps: 2, text: 'The parser is off by one day.' } });
    // its call returned: no longer followed
    w.saw({ ts: now, itemId: 'toolu_A', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'item.completed', item: { ...item, status: 'completed' } } });
    expect(w.size).toBe(0);
  });

  it('follows a workflow by its agents', () => {
    const { main } = claudeSession();
    const out: HarnessEvent[] = [];
    const w = new SubagentWatch({ kind: 'claude-code', transcript: () => main, find: () => undefined, emit: (e) => out.push(...e), now: () => Date.parse(ts(30)) });
    const item: ItemSummary = { itemId: 'toolu_W', type: 'subagent', title: 'Workflow: survey', status: 'completed', detail: { kind: 'subagent', agentType: 'workflow', agentId: 'wf_run1', background: true, run: 'running' } };
    w.saw({ ts: Date.parse(ts(15)), itemId: 'toolu_W', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'item.completed', item } });
    w.poll();
    expect(out[0]?.body).toMatchObject({ t: 'item.progress', itemId: 'toolu_W', steps: 2, text: 'repo-b · Survey (1/2)' });
  });
});
