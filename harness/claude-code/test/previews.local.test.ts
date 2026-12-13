import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import { ClaudeTuiSession, type TuiHook, type TuiLink } from '../src/index.js';
import { claudeFullSizes } from '../src/subagent.js';
import { AsyncQueue } from '../src/queue.js';
import { PREVIEW_FIELD_MAX, PREVIEW_PLAN_MAX, approvalPreview, oneLine, planTitle, preview, resultPreviewText } from '../src/tools.js';
import type { PermissionResult } from '../src/types.js';
import { bodies, collectUntil, input, isTurnCompleted, sdk, type FakeQuery } from './fake-query.js';
import { run, setup, uuidOf } from './claude-code-helpers.js';

it.each(['Bash', 'PowerShell'])('keeps exact whitespace available for %s command input', tool => {
  const command = 'echo "a  b"\necho 界';
  expect(claudeFullSizes(tool, { command }, oneLine(command, 120))).toEqual({ input: Buffer.byteLength(command) });
  expect(claudeFullSizes(tool, { command: 'echo hi' }, 'echo hi')).toBeUndefined();
});

// Shapes follow Claude Code 2.1.x / Agent SDK 0.3.x messages; the values are made up.

type Opts = Parameters<NonNullable<FakeQuery['options']['canUseTool']>>[2];
const ask = (q: FakeQuery, tool: string, toolInput: Record<string, unknown>, requestId: string, o: Partial<Opts> = {}) =>
  q.options.canUseTool!(tool, toolInput, { signal: new AbortController().signal, toolUseID: `tu-${requestId}`, requestId, ...o } as Opts) as Promise<PermissionResult>;

async function inTurn() {
  const ctx = await setup({ run: { ...run, profile: 'ask' } });
  ctx.give('t1', 'a');
  await ctx.s.startTurn('t1', [input('a', 'go')]);
  await ctx.q.waitWritten(1);
  return ctx;
}

/** A user message carrying one tool result and the CLI's structured `tool_use_result` for it. */
const resultWith = (id: string, content: unknown, toolUseResult: unknown, parent: string | null = null) => ({
  ...sdk.toolResult(id, content, false, parent),
  tool_use_result: toolUseResult,
});

const completed = (evs: HarnessEvent[], id: string) => bodies(evs, 'item.completed').find((b) => b.item.itemId === id)!.item;

describe('approval cards show what is approved (inputPreview)', () => {
  it('a command whole, with what it says it does', async () => {
    const { q, it } = await inTurn();
    void ask(q, 'Bash', { command: 'git commit -am "tidy up"\ngit log -1', description: 'Commit the changes' }, 'r1');
    const opened = (await collectUntil(it, (e) => e.body.t === 'request.opened')).at(-1)!.body;
    expect(opened).toMatchObject({ kind: 'tool_approval', title: 'Bash: git commit -am "tidy up" git log -1', inputPreview: 'git commit -am "tidy up"\ngit log -1\n# Commit the changes' });
  });

  it('a write: its path and the head of what it writes; an edit as a small diff', () => {
    expect(approvalPreview('Write', { file_path: '/w/poem.txt', content: 'Moss on the old wall,\nrain in the gutter.\n' })).toBe(
      '/w/poem.txt\n+Moss on the old wall,\n+rain in the gutter.',
    );
    expect(approvalPreview('Write', { file_path: '/w/empty.txt', content: '' })).toBe('/w/empty.txt\n(empty file)');
    expect(approvalPreview('Edit', { file_path: '/w/poem.txt', old_string: 'Moss on the old wall,', new_string: 'Ivy on the old wall,\nand more.', replace_all: false })).toBe(
      '/w/poem.txt\n-Moss on the old wall,\n+Ivy on the old wall,\n+and more.',
    );
    expect(approvalPreview('Edit', { file_path: '/w/a.ts', old_string: 'foo', new_string: 'bar', replace_all: true })).toBe('/w/a.ts (every occurrence)\n-foo\n+bar');
    expect(approvalPreview('MultiEdit', { file_path: '/w/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] })).toBe(
      '/w/a.ts\n-a\n+b\n@@\n-c\n+d',
    );
    expect(approvalPreview('NotebookEdit', { notebook_path: '/w/n.ipynb', cell_id: 'c3', new_source: 'print(1)\nprint(2)', edit_mode: 'insert' })).toBe(
      '/w/n.ipynb (insert cell c3)\n+print(1)\n+print(2)',
    );
    expect(approvalPreview('NotebookEdit', { notebook_path: '/w/n.ipynb', cell_id: 'c3', new_source: '', edit_mode: 'delete' })).toBe('/w/n.ipynb (delete cell c3)');
  });

  it('other tools: their input fields, one line each; a question has none (its questions say it)', () => {
    expect(approvalPreview('WebFetch', { url: 'https://example.com/a', prompt: 'Summarise\nthe page' })).toBe('url: https://example.com/a\nprompt: Summarise the page');
    expect(approvalPreview('mcp__notes__append', { note: 'buy milk', tags: ['home'] })).toBe('note: buy milk\ntags: ["home"]');
    expect(approvalPreview('AskUserQuestion', { questions: [{ question: 'Which colour?' }] })).toBeUndefined();
    expect(approvalPreview('EnterPlanMode', {})).toBeUndefined();
  });

  it('a path inside the working directory is written relative to it, as the result and diff.updated write it; one outside stays whole', async () => {
    expect(approvalPreview('Write', { file_path: '/tmp/x/notes/a.md', content: 'hi\n' }, '/tmp/x')).toBe('notes/a.md\n+hi');
    expect(approvalPreview('Edit', { file_path: '/srv/other/a.md', old_string: 'a', new_string: 'b' }, '/tmp/x')).toBe('/srv/other/a.md\n-a\n+b');
    expect(approvalPreview('mcp__fs__read', { path: '/tmp/x/src/a.ts', limit: 10 }, '/tmp/x')).toBe('path: src/a.ts\nlimit: 10');
    const { q, it } = await inTurn();
    void ask(q, 'Write', { file_path: '/tmp/x/poem.txt', content: 'Rain.\n' }, 'r1');
    const opened = (await collectUntil(it, (e) => e.body.t === 'request.opened')).at(-1)!.body;
    expect(opened).toMatchObject({ kind: 'file_change', inputPreview: 'poem.txt\n+Rain.' });
  });

  it('a cut never splits a surrogate pair (an emoji)', () => {
    const smile = '\u{1F600}';
    const at = (n: number) => `${'a'.repeat(n)}${smile}${'b'.repeat(10)}`;
    expect(oneLine(at(8), 10)).toBe(`${'a'.repeat(8)}…`);
    expect(preview(at(8), 10)).toEqual({ preview: `${'a'.repeat(8)}…`, truncated: true });
    expect(preview(at(7), 10).preview).toBe(`${'a'.repeat(7)}${smile}…`);
    const cmd = approvalPreview('Bash', { command: at(PREVIEW_FIELD_MAX - 2) })!;
    expect(cmd).toBe(`${'a'.repeat(PREVIEW_FIELD_MAX - 2)}…`);
  });

  it('each field is capped: a long command, a long file, many lines', () => {
    const cmd = approvalPreview('Bash', { command: `echo ${'x'.repeat(10_000)}` })!;
    expect(cmd.length).toBe(PREVIEW_FIELD_MAX);
    expect(cmd.endsWith('…')).toBe(true);
    const content = Array.from({ length: 2000 }, (_, i) => `line ${i} of a generated file`).join('\n');
    const w = approvalPreview('Write', { file_path: '/w/big.txt', content })!;
    expect(w.length).toBeLessThanOrEqual('/w/big.txt\n'.length + PREVIEW_FIELD_MAX + 40);
    expect(w.split('\n').at(-1)).toMatch(/^… \d+ more lines$/);
    // One line longer than the cap is cut, and the rest counted.
    const one = approvalPreview('Write', { file_path: '/w/min.js', content: `${'y'.repeat(9000)}\nnext` })!;
    expect(one.split('\n')).toEqual(['/w/min.js', `+${'y'.repeat(PREVIEW_FIELD_MAX - 2)}…`, '… 1 more line']);
  });
});

describe('ExitPlanMode / EnterPlanMode', () => {
  const plan = '# Add a README\n\n1. Write README.md with usage\n2. Link it from the docs index\n';

  it('the approval: titled by the plan, the plan as its preview (up to 32 KiB), no risk, still a tool approval', async () => {
    const { q, it, s, conform } = await inTurn();
    q.push(sdk.init(), sdk.toolUse('tu-p1', 'ExitPlanMode', { plan }));
    const evs = await collectUntil(it, (e) => e.body.t === 'item.started');
    const p = ask(q, 'ExitPlanMode', { plan }, 'p1', { title: 'ExitPlanMode' } as Partial<Opts>);
    await collectUntil(it, (e) => e.body.t === 'request.opened', evs);
    expect(bodies(evs, 'item.started').at(-1)!.item).toMatchObject({ itemId: 'tu-p1', title: 'Plan: Add a README', inputSummary: 'Add a README' });
    expect(evs.at(-1)!.body).toMatchObject({ kind: 'tool_approval', title: 'Plan: Add a README', risk: {}, inputPreview: plan });
    expect((evs.at(-1)!.body as { risk: object }).risk).toEqual({});
    await s.respond('p1', { kind: 'allow_once' });
    await p;
    q.push(sdk.toolResult('tu-p1', 'User has approved your plan. You can now start coding.'), sdk.text('m1', 'Writing it now.'), sdk.result({ uuids: [uuidOf(q, 0)], result: 'Writing it now.' }));
    const rest = await collectUntil(it, isTurnCompleted);
    conform();
    expect(completed(rest, 'tu-p1').result).toMatchObject({ preview: 'Plan approved', isError: false });
  });

  it('a long plan is cut at 32 KiB; one without a heading reads "Plan ready for approval"; "# Plan: …" is not doubled', () => {
    const long = `# Big plan\n${'- step\n'.repeat(10_000)}`;
    const pv = approvalPreview('ExitPlanMode', { plan: long })!;
    expect(pv.length).toBe(PREVIEW_PLAN_MAX);
    expect(pv.endsWith('…')).toBe(true);
    expect(planTitle({ plan: 'just do it' })).toBe('Plan ready for approval');
    expect(planTitle({ plan: '# Plan: Add a README\n…' })).toBe('Plan: Add a README');
    expect(planTitle({ plan: 'Intro\n\n## Steps\n- a' })).toBe('Plan: Steps');
  });

  it("entering plan mode reads 'Plan mode on', not the instructions the model gets", async () => {
    const { q, it, conform } = await inTurn();
    q.push(
      sdk.init(),
      sdk.toolUse('ep', 'EnterPlanMode', {}),
      sdk.toolResult('ep', 'Entered plan mode. You should now focus on exploring the codebase and designing an implementation approach.\n\nIn plan mode, you should: …'),
      sdk.result({ uuids: [uuidOf(q, 0)] }),
    );
    const evs = await collectUntil(it, isTurnCompleted);
    conform();
    expect(completed(evs, 'ep').result).toMatchObject({ preview: 'Plan mode on', truncated: false });
  });
});

describe('result previews are for people', () => {
  it("a subagent: titled with its kind, its report without the wrappers the model reads it in", async () => {
    const { q, it, conform } = await inTurn();
    const report = 'Files here:\n- note.txt\n- poem.txt\n\nnote.txt says: hello.';
    q.push(
      sdk.init(),
      sdk.toolUse('ag', 'Agent', { description: 'List files and read note.txt', prompt: 'List the files…', subagent_type: 'general-purpose' }),
      sdk.toolUse('sub-ls', 'Bash', { command: 'ls' }, 'ag'),
      sdk.toolResult('sub-ls', 'note.txt\npoem.txt', false, 'ag'),
      resultWith(
        'ag',
        [
          { type: 'text', text: '  <tools-used-before-summary>Bash</tools-used-before-summary>\n  \n[Subagent hand-back] The text below is the final report of a subagent…\n  ' + report.replaceAll('\n', '\n  ') },
        ],
        {
          status: 'completed',
          prompt: 'List the files…',
          agentId: 'a1b2c3',
          agentType: 'general-purpose',
          toolsUsed: ['Bash'],
          content: [
            { type: 'text', text: '<tools-used-before-summary>Bash</tools-used-before-summary>\n' },
            { type: 'text', text: report },
          ],
          totalDurationMs: 2100,
          totalTokens: 5000,
          totalToolUseCount: 1,
        },
      ),
      sdk.text('m1', 'Two files.'),
      sdk.result({ uuids: [uuidOf(q, 0)], result: 'Two files.' }),
    );
    const evs = await collectUntil(it, isTurnCompleted);
    conform(evs);
    expect(bodies(evs, 'item.started').find((b) => b.item.itemId === 'ag')!.item.title).toBe('Agent(general-purpose): List files and read note.txt');
    expect(completed(evs, 'ag').result).toEqual({ preview: report, truncated: false, isError: false });
  });

  it('a subagent without a structured result still loses the tools-used tag', () => {
    expect(resultPreviewText('Agent', {}, '<tools-used-before-summary>Read</tools-used-before-summary>\nDone: 3 files.', undefined, false)).toBe('Done: 3 files.');
  });

  it("a file change: 'created poem.txt (+4)' / 'poem.txt +1 −1', and diff.updated with the turn's files; never the original file", async () => {
    const { q, it, conform } = await inTurn();
    const original = 'Moss on the old wall,\nrain in the gutter,\na cat on the sill,\nbread on the table.\n\n\n\n\nkept-only-in-the-original-file\n';
    const poem = 'Moss on the old wall,\nrain in the gutter,\na cat on the sill,\nbread on the table.\n';
    q.push(
      sdk.init(),
      sdk.toolUse('w1', 'Write', { file_path: '/tmp/x/poem.txt', content: poem }),
      resultWith('w1', 'File created successfully at: /tmp/x/poem.txt (file state is current in your context — no need to Read it back)', {
        type: 'create',
        filePath: '/tmp/x/poem.txt',
        content: poem,
        structuredPatch: [],
        originalFile: null,
      }),
      sdk.toolUse('e1', 'Edit', { file_path: '/tmp/x/poem.txt', old_string: 'Moss on the old wall,', new_string: 'Ivy on the old wall,', replace_all: false }),
      resultWith('e1', 'The file /tmp/x/poem.txt has been updated successfully.', {
        filePath: '/tmp/x/poem.txt',
        oldString: 'Moss on the old wall,',
        newString: 'Ivy on the old wall,',
        originalFile: original,
        structuredPatch: [
          { oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: ['-Moss on the old wall,', '+Ivy on the old wall,', ' rain in the gutter,', ' a cat on the sill,', ' bread on the table.'] },
        ],
        userModified: false,
        replaceAll: false,
      }),
      sdk.toolUse('e2', 'Edit', { file_path: '/srv/other/notes.md', old_string: 'a', new_string: 'b\nc' }),
      resultWith('e2', 'The file /srv/other/notes.md has been updated successfully.', {
        filePath: '/srv/other/notes.md',
        originalFile: 'a\n',
        structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-a', '+b', '+c'] }],
      }),
      sdk.text('m1', 'Done.'),
      sdk.result({ uuids: [uuidOf(q, 0)], result: 'Done.' }),
    );
    const evs = await collectUntil(it, isTurnCompleted);
    conform(evs);
    expect(completed(evs, 'w1').result!.preview).toBe('created poem.txt (+4)');
    expect(completed(evs, 'e1').result!.preview).toBe('poem.txt +1 −1');
    expect(completed(evs, 'e2').result!.preview).toBe('/srv/other/notes.md +2 −1');
    expect(bodies(evs, 'diff.updated')).toEqual([
      { t: 'diff.updated', files: [{ path: 'poem.txt', added: 4, removed: 0 }] },
      { t: 'diff.updated', files: [{ path: 'poem.txt', added: 5, removed: 1 }] },
      {
        t: 'diff.updated',
        files: [
          { path: 'poem.txt', added: 5, removed: 1 },
          { path: '/srv/other/notes.md', added: 2, removed: 1 },
        ],
      },
    ]);
    const d = evs.find((e) => e.body.t === 'diff.updated')!;
    expect(d).toMatchObject({ turnId: 't1', level: 'detail', audience: 'commentary', durability: 'durable' });
    expect(d.native).toBeUndefined();
    // The original file is the CLI's (native, for operators); no public body carries it.
    expect(JSON.stringify(evs.map((e) => e.body))).not.toContain('kept-only-in-the-original-file');
  });

  it("a subagent's file change (no structured result) says what it did, without counts or a diff", async () => {
    const { q, it, conform } = await inTurn();
    q.push(
      sdk.init(),
      sdk.toolUse('ag', 'Agent', { description: 'fix typo' }),
      sdk.toolUse('se', 'Edit', { file_path: '/tmp/x/a.md', old_string: 'teh', new_string: 'the' }, 'ag'),
      sdk.toolResult('se', 'The file /tmp/x/a.md has been updated successfully.', false, 'ag'),
      sdk.toolResult('ag', 'fixed'),
      sdk.result({ uuids: [uuidOf(q, 0)] }),
    );
    const evs = await collectUntil(it, isTurnCompleted);
    conform();
    expect(completed(evs, 'se').result!.preview).toBe('edited a.md');
    expect(bodies(evs, 'diff.updated')).toEqual([]);
  });

  it("ToolSearch: 'loaded: A, B' or 'no matching tools', never its diagnostics (local server names, error pages)", async () => {
    const { q, it, conform } = await inTurn();
    q.push(
      sdk.init(),
      sdk.toolUse('ts1', 'ToolSearch', { query: 'todo list', max_results: 5 }),
      resultWith('ts1', [{ type: 'tool_reference', tool_name: 'TodoWrite' }, { type: 'tool_reference', tool_name: 'TaskCreate' }], {
        matches: ['TodoWrite', 'TaskCreate'],
        query: 'todo list',
        total_deferred_tools: 15,
      }),
      sdk.toolUse('ts2', 'ToolSearch', { query: 'select:TodoWrite' }),
      resultWith(
        'ts2',
        'No matching deferred tools found. Note: these configured MCP servers failed to connect: my-local-srv (503): "<html><head><title>503 Service Temporarily Unavailable</title></head></html>".',
        { matches: [], query: 'select:TodoWrite', total_deferred_tools: 15, failed_mcp_servers: [{ name: 'my-local-srv', errorCode: '503', error: '<html>503</html>' }] },
      ),
      // A subagent's call has no structured result: the references still name the tools.
      sdk.toolUse('ag', 'Agent', { description: 'look around' }),
      sdk.toolUse('ts3', 'ToolSearch', { query: 'cron' }, 'ag'),
      sdk.toolResult('ts3', [{ type: 'tool_reference', tool_name: 'CronCreate' }], false, 'ag'),
      sdk.toolResult('ag', 'ok'),
      sdk.result({ uuids: [uuidOf(q, 0)] }),
    );
    const evs = await collectUntil(it, isTurnCompleted);
    conform();
    expect(completed(evs, 'ts1').result!.preview).toBe('loaded: TodoWrite, TaskCreate');
    expect(completed(evs, 'ts2').result!.preview).toBe('no matching tools');
    expect(completed(evs, 'ts3').result!.preview).toBe('loaded: CronCreate');
    expect(JSON.stringify(evs.map((e) => e.body))).not.toContain('my-local-srv');
  });

  it('Read: the file without cat -n line numbers', async () => {
    const { q, it, conform } = await inTurn();
    q.push(
      sdk.init(),
      sdk.toolUse('r1', 'Read', { file_path: '/tmp/x/note.txt' }),
      resultWith('r1', '1\thello\n2\tworld\n3\t', { type: 'text', file: { filePath: '/tmp/x/note.txt', content: 'hello\nworld\n', numLines: 3, startLine: 1, totalLines: 3 } }),
      sdk.toolUse('ag', 'Agent', { description: 'read it' }),
      sdk.toolUse('r2', 'Read', { file_path: '/tmp/x/note.txt' }, 'ag'),
      sdk.toolResult('r2', '     1\thello\n     2\t\tindented\n     3\t', false, 'ag'),
      sdk.toolResult('ag', 'ok'),
      sdk.result({ uuids: [uuidOf(q, 0)] }),
    );
    const evs = await collectUntil(it, isTurnCompleted);
    conform();
    expect(completed(evs, 'r1').result!.preview).toBe('hello\nworld');
    expect(completed(evs, 'r2').result!.preview).toBe('hello\n\tindented');
    // Text that is not numbered is left alone; so is an error.
    expect(resultPreviewText('Read', {}, 'No such file', undefined, false)).toBe('No such file');
    expect(resultPreviewText('Read', {}, '1\tx', undefined, true)).toBe('1\tx');
  });
});

describe('system/thinking_tokens', () => {
  it('is not one durable native event per chunk: summed on the turn and reported once with its usage', async () => {
    const { q, it, conform } = await inTurn();
    q.push(sdk.init());
    let total = 0;
    for (let i = 1; i <= 50; i++) {
      q.push(sdk.thinkingDelta('…'), sdk.system('thinking_tokens', { estimated_tokens: i * 3, estimated_tokens_delta: 3, user_message_uuid: uuidOf(q, 0) }));
      total += 3;
    }
    q.push(sdk.text('m1', 'Seven.'), sdk.result({ uuids: [uuidOf(q, 0)], result: 'Seven.' }));
    const evs = await collectUntil(it, isTurnCompleted);
    conform(evs);
    expect(bodies(evs, 'native').map((n) => n.name)).not.toContain('system/thinking_tokens');
    expect(bodies(evs, 'native').map((n) => n.name)).toContain('system/init'); // HC-6's natives stay
    expect(bodies(evs, 'usage')).toHaveLength(1);
    expect(bodies(evs, 'usage')[0]!.usage).toMatchObject({ thinkingTokensEstimate: total, totalCostUsd: 0.001 });
    expect(bodies(evs, 'turn.completed')[0]!.usage).toMatchObject({ thinkingTokensEstimate: total });
  });
});

describe('a synthetic API error message', () => {
  const apiError = (text: string, error: string) => ({
    type: 'assistant',
    message: {
      id: 'synthetic-1',
      role: 'assistant',
      model: '<synthetic>',
      content: [{ type: 'text', text }],
      stop_reason: 'stop_sequence',
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    parent_tool_use_id: null,
    error,
    is_api_error_message: true,
    api_error_status: 404,
    uuid: 'a0000000-0000-4000-8000-000000000001',
    session_id: 'sess-1',
  });
  const says = "There's an issue with the selected model (no-such-model). It may not exist or you may not have access to it.";

  it('fails the turn once: its words as the text so far (a card shows a failed turn by it), no notice, never the answer', async () => {
    const { q, it, conform } = await inTurn();
    q.push(sdk.init(), apiError(says, 'model_not_found'), sdk.result({ uuids: [uuidOf(q, 0)], is_error: true, result: says, terminal_reason: 'api_error' }));
    const evs = await collectUntil(it, isTurnCompleted);
    conform(evs);
    expect(bodies(evs, 'notice')).toEqual([]);
    expect(bodies(evs, 'text.snapshot')).toEqual([{ t: 'text.snapshot', text: says, final: false }]);
    // The SDK's error kind stays for operators.
    expect((evs.find((e) => e.body.t === 'text.snapshot')!.native as { error: string }).error).toBe('model_not_found');
    expect(bodies(evs, 'turn.completed')[0]).toMatchObject({ status: 'failed', error: { code: 'api_error', message: says } });
  });

  it('is never the answer, also of a turn the CLI ends as a success with no result text', async () => {
    const { q, it, conform } = await inTurn();
    q.push(sdk.init(), apiError('API Error: 529 overloaded', 'overloaded'), sdk.result({ uuids: [uuidOf(q, 0)], result: '' }));
    const evs = await collectUntil(it, isTurnCompleted);
    conform();
    expect(bodies(evs, 'turn.completed')[0]).toMatchObject({ status: 'completed' });
    expect(bodies(evs, 'text.snapshot').filter((x) => x.final)).toEqual([]);
  });

  it('a rate limit keeps its notice (rate_limited); a real message with an error is unchanged', async () => {
    const { q, it, conform } = await inTurn();
    q.push(
      sdk.init(),
      apiError('API Error: Rate limit reached', 'rate_limit'),
      { ...sdk.text('m2', 'Partial answer.'), error: 'max_output_tokens' },
      sdk.result({ uuids: [uuidOf(q, 0)], result: 'Partial answer.' }),
    );
    const evs = await collectUntil(it, isTurnCompleted);
    conform();
    expect(bodies(evs, 'notice').map((n) => [n.code, n.message])).toEqual([
      ['rate_limited', 'assistant error: rate_limit'],
      ['other', 'assistant error: max_output_tokens'],
    ]);
    expect(bodies(evs, 'text.snapshot').at(-1)).toEqual({ t: 'text.snapshot', text: 'Partial answer.', final: true });
  });
});

describe('diff.updated', () => {
  it('is not sent again when a change moves no count (the set reads as the last one did)', async () => {
    const { q, it, conform } = await inTurn();
    const patch = (lines: string[]) => ({ filePath: '/tmp/x/a.txt', structuredPatch: lines.length ? [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines }] : [] });
    q.push(
      sdk.init(),
      sdk.toolUse('e1', 'Edit', { file_path: '/tmp/x/a.txt', old_string: 'a', new_string: 'b' }),
      resultWith('e1', 'The file /tmp/x/a.txt has been updated successfully.', patch(['-a', '+b'])),
      sdk.toolUse('e2', 'Edit', { file_path: '/tmp/x/a.txt', old_string: 'b', new_string: 'b' }),
      resultWith('e2', 'The file /tmp/x/a.txt has been updated successfully.', patch([])),
      sdk.toolUse('e3', 'Edit', { file_path: '/tmp/x/c.txt', old_string: 'c', new_string: 'c' }),
      resultWith('e3', 'The file /tmp/x/c.txt has been updated successfully.', { ...patch([]), filePath: '/tmp/x/c.txt' }),
      sdk.result({ uuids: [uuidOf(q, 0)] }),
    );
    const evs = await collectUntil(it, isTurnCompleted);
    conform(evs);
    expect(bodies(evs, 'diff.updated')).toEqual([
      { t: 'diff.updated', files: [{ path: 'a.txt', added: 1, removed: 1 }] },
      // A file new to the set is said, even with no lines counted.
      {
        t: 'diff.updated',
        files: [
          { path: 'a.txt', added: 1, removed: 1 },
          { path: 'c.txt', added: 0, removed: 0 },
        ],
      },
    ]);
  });
});

describe('the terminal UI (hooks) shows the same previews', () => {
  function tui() {
    const hooks = new AsyncQueue<TuiHook>();
    const l: TuiLink = { send: async () => undefined, hooks, close: () => undefined };
    const s = new ClaudeTuiSession('sid-1', l);
    const events: HarnessEvent[] = [];
    void (async () => {
      for await (const e of s.events) events.push(e);
    })();
    return { s, hooks, events };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('a permission prompt carries what is approved; a finished write reads as the change it made', async () => {
    const { s, hooks, events } = tui();
    await s.startTurn('t1', [input('a', 'go')]);
    hooks.push({ event: 'PermissionRequest', body: { tool_name: 'Bash', tool_input: { command: 'rm -rf dist', description: 'Clean the build' }, cwd: '/tmp/x' }, answer: () => undefined });
    hooks.push({ event: 'PermissionRequest', body: { tool_name: 'Write', tool_input: { file_path: '/tmp/x/a.md', content: 'hi\n' }, cwd: '/tmp/x' }, answer: () => undefined });
    hooks.push({ event: 'PreToolUse', body: { tool_name: 'Write', tool_input: { file_path: '/tmp/x/a.md', content: 'hi\n' }, tool_use_id: 'tu1', cwd: '/tmp/x' } });
    hooks.push({
      event: 'PostToolUse',
      body: { tool_name: 'Write', tool_input: { file_path: '/tmp/x/a.md', content: 'hi\n' }, tool_response: { type: 'create', filePath: '/tmp/x/a.md', content: 'hi\n', structuredPatch: [] }, tool_use_id: 'tu1', cwd: '/tmp/x' },
    });
    await tick();
    const opened = events.map((e) => e.body).filter((b) => b.t === 'request.opened');
    expect(opened.map((b) => b.inputPreview)).toEqual(['rm -rf dist\n# Clean the build', 'a.md\n+hi']);
    const done = events.map((e) => e.body).find((b) => b.t === 'item.completed');
    expect(done).toMatchObject({ item: { status: 'completed', result: { preview: 'created a.md (+1)', isError: false } } });
  });
});

describe('item.detail (file and read) on Claude Code headless (#SI-4)', () => {
  it('attaches file detail (+added/-removed from structuredPatch or input fallback) and read detail on READ_TOOLS #SI-4', async () => {
    const { q, it, conform } = await inTurn();
    q.push(
      sdk.init(),
      // Write with structuredPatch / type create
      sdk.toolUse('w1', 'Write', { file_path: '/tmp/x/src/a.ts', content: 'line1\nline2\nline3\n' }),
      resultWith('w1', 'created', { type: 'create', filePath: '/tmp/x/src/a.ts', content: 'line1\nline2\nline3\n', structuredPatch: [] }),
      // Edit with structuredPatch
      sdk.toolUse('e1', 'Edit', { file_path: '/tmp/x/src/a.ts', old_string: 'line2', new_string: 'line2a\nline2b' }),
      resultWith('e1', 'updated', {
        filePath: '/tmp/x/src/a.ts',
        structuredPatch: [{ lines: [' line1', '-line2', '+line2a', '+line2b', ' line3'] }],
      }),
      // MultiEdit without structuredPatch (fallback to edits[] old_string/new_string)
      sdk.toolUse('m1', 'MultiEdit', {
        file_path: '/tmp/x/src/b.ts',
        edits: [
          { old_string: 'a\nb', new_string: 'a\nc\nd' },
          { old_string: 'x', new_string: 'y' },
        ],
      }),
      sdk.toolResult('m1', 'updated'),
      // Read, NotebookRead, Glob, Grep, LS (plus pattern-only Grep without path and Write without structured result)
      sdk.toolUse('r1', 'Read', { file_path: '/tmp/x/src/a.ts' }),
      sdk.toolResult('r1', 'line1'),
      sdk.toolUse('r2', 'NotebookRead', { notebook_path: '/tmp/x/nb.ipynb' }),
      sdk.toolResult('r2', 'cells'),
      sdk.toolUse('r3', 'Glob', { pattern: '**/*.ts', path: '/tmp/x/src' }),
      sdk.toolResult('r3', 'src/a.ts'),
      sdk.toolUse('r4', 'Grep', { pattern: 'line2', path: '/tmp/x/src' }),
      sdk.toolResult('r4', 'src/a.ts:2'),
      sdk.toolUse('r5', 'LS', { path: '/tmp/x/src' }),
      sdk.toolResult('r5', 'a.ts'),
      sdk.toolUse('r6', 'Grep', { pattern: 'foo.*bar' }),
      sdk.toolResult('r6', 'no matches'),
      sdk.toolUse('w2', 'Write', { file_path: '/tmp/x/src/overwrite.ts', content: 'x\ny\n' }),
      sdk.toolResult('w2', 'updated'),
      sdk.text('msg1', 'Done.'),
      sdk.result({ uuids: [uuidOf(q, 0)], result: 'Done.' }),
    );
    const evs = await collectUntil(it, isTurnCompleted);
    conform(evs);
    // item.started has file path & op without counts yet
    const w1Started = bodies(evs, 'item.started').find((b) => b.item.itemId === 'w1')!.item;
    expect(w1Started.detail).toEqual({ kind: 'file', files: [{ path: 'src/a.ts', op: 'edit' }] });
    // item.completed carries accurate counts
    expect(completed(evs, 'w1').detail).toEqual({ kind: 'file', files: [{ path: 'src/a.ts', op: 'create', added: 3, removed: 0 }] });
    expect(completed(evs, 'e1').detail).toEqual({ kind: 'file', files: [{ path: 'src/a.ts', op: 'edit', added: 2, removed: 1 }] });
    expect(completed(evs, 'm1').detail).toEqual({ kind: 'file', files: [{ path: 'src/b.ts', op: 'edit', added: 3, removed: 2 }] });
    // Write without structured result omits line counts (overwrite line delta is unknown).
    expect(completed(evs, 'w2').detail).toEqual({ kind: 'file', files: [{ path: 'src/overwrite.ts', op: 'edit' }] });
    // READ_TOOLS carry kind 'read' with appropriate ops; pattern-only Grep omits detail (no fake filename).
    expect(completed(evs, 'r1').detail).toEqual({ kind: 'read', files: [{ path: 'src/a.ts', op: 'read' }] });
    expect(completed(evs, 'r2').detail).toEqual({ kind: 'read', files: [{ path: 'nb.ipynb', op: 'read' }] });
    expect(completed(evs, 'r3').detail).toEqual({ kind: 'read', files: [{ path: 'src', op: 'search' }] });
    expect(completed(evs, 'r4').detail).toEqual({ kind: 'read', files: [{ path: 'src', op: 'search' }] });
    expect(completed(evs, 'r5').detail).toEqual({ kind: 'read', files: [{ path: 'src', op: 'list' }] });
    expect(completed(evs, 'r6').detail).toBeUndefined();
    // diff.updated carries cumulative turn totals
    expect(bodies(evs, 'diff.updated').at(-1)).toEqual({ t: 'diff.updated', files: [{ path: 'src/a.ts', added: 5, removed: 1 }] });
  });
});
