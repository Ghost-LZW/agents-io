import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent, NoticeBlocked } from '@agents-io/protocol';
import { AgyTranscriptParser } from '../../src/observe/parse-agy.js';
import { ClaudeTranscriptParser } from '../../src/observe/parse-claude.js';
import { CodexTranscriptParser } from '../../src/observe/parse-codex.js';
import { fixture } from './helpers.js';

/*
 * A harness's own blocks, as each followed session's transcript writes them (feature `notice.blocked`):
 * one `notice` with code `blocked` whatever the harness, saying who blocked what, why, and what the
 * person can do. The lines are real-shaped: the harnesses' own wording and fields, as found in real
 * transcripts, with names replaced.
 */

const blocks = (events: HarnessEvent[]) =>
  events.flatMap((e) => (e.body.t === 'notice' && e.body.code === 'blocked' ? [{ turnId: e.turnId, itemId: e.itemId, ...(e.body.blocked as NoticeBlocked) }] : []));
const status = (events: HarnessEvent[], itemId: string) =>
  events.flatMap((e) => (e.body.t === 'item.completed' && e.body.item.itemId === itemId ? [e.body.item.status] : [])).at(-1);
const ended = (events: HarnessEvent[]) => events.flatMap((e) => (e.body.t === 'turn.completed' ? [`${e.body.turnId} ${e.body.status}${e.body.error ? ` ${e.body.error.code}` : ''}`] : []));

describe('blocks by the harness side, in followed sessions (feature notice.blocked)', () => {
  it('Claude Code: a hook, its safety check, and three refusals (went on once, fell back, gave up) are told once each; a permission callback and a person are not', () => {
    const p = new ClaudeTranscriptParser({ fileKey: 'fkblock1', cwd: '/home/dev/src/app', now: () => 0 });
    const events = readFileSync(fixture('blocked.jsonl'), 'utf8').split('\n').filter(Boolean).flatMap((l) => p.line(JSON.parse(l)));
    const got = blocks(events);
    expect(got).toEqual([
      { turnId: 'o:p-0601', itemId: 'toolu_push1', by: 'hook', what: 'tool', title: 'Bash: git push origin main', kind: 'PreToolUse:Bash hook', reason: 'pushing to main is not allowed here', remedy: 'change_hook' },
      expect.objectContaining({ turnId: 'o:p-0602', itemId: 'toolu_rm1', by: 'harness', what: 'tool', kind: 'safety check (dangerousRemoval)', remedy: 'allow' }),
      expect.objectContaining({ turnId: 'o:p-0603', by: 'policy', what: 'reply', kind: 'cyber', remedy: 'none', wentOn: true }),
      expect.objectContaining({ turnId: 'o:p-0604', by: 'policy', what: 'reply', kind: 'cyber', remedy: 'none', wentOn: true }),
      expect.objectContaining({ turnId: 'o:p-0605', by: 'policy', what: 'reply', remedy: 'rephrase', stopped: true }),
    ]);
    // The harness's words a person reads: the safety check's first sentence and what it flagged, not its orders to the model.
    expect(got[1]!.reason).toBe(
      'Permission for this command was denied by a built-in Claude Code safety check, not by the user. This command could not be checked for dangerous rm operations: the shell may read it differently than it was parsed. This requires explicit approval.',
    );
    expect(got[2]!.reason).toContain("blocked under Anthropic's Usage Policy");
    expect(got[3]!.reason).toContain('Switched to Test 0.');
    expect(got[4]!.reason).toContain('safeguards flagged this message');
    // A blocked call never ran; the person's and the callback's own "no" stay failures of their own.
    expect(status(events, 'toolu_push1')).toBe('declined');
    expect(status(events, 'toolu_rm1')).toBe('declined');
    expect(status(events, 'toolu_date1')).toBe('failed');
    expect(status(events, 'toolu_date2')).toBe('failed');
    // A refusal it went on from is not a failed turn; one it gave up on is, once (no second notice for its retry).
    expect(ended(events)).toEqual(['o:p-0601 completed', 'o:p-0602 completed', 'o:p-0603 completed', 'o:p-0604 completed', 'o:p-0605 failed refusal', 'o:p-0606 interrupted']);
    expect(events.filter((e) => e.body.t === 'notice' && e.body.code === 'other' && /safeguards/.test(e.body.message))).toEqual([]);
    // Each block is right after its step, in its turn.
    const at = events.findIndex((e) => e.body.t === 'notice' && e.itemId === 'toolu_push1');
    expect(events[at - 1]?.body).toMatchObject({ t: 'item.completed', item: { itemId: 'toolu_push1' } });
  });

  it('Codex: its auto review (a command with no item, and an MCP call), its exec policy, a tool safety policy, the sandbox, and a policy error', () => {
    const p = new CodexTranscriptParser({ fileKey: 'cxblock1', cwd: '/home/dev/src/app', now: () => 0 });
    const t = (n: number) => `2026-12-05T10:00:${String(n).padStart(2, '0')}.000Z`;
    const lines = [
      { timestamp: t(0), type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test', cwd: '/home/dev/src/app', sandbox_policy: { type: 'workspace-write', network_access: false } } },
      { timestamp: t(1), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { timestamp: t(1), type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'Publish the repository' }] } } },
      { timestamp: t(2), ordinal: 10, type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'call_gh1', arguments: JSON.stringify({ cmd: "gh repo create app --private --source=. --remote=origin --push" }) } },
      {
        timestamp: t(3),
        ordinal: 11,
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_gh1',
          output:
            'exec_command failed for `/bin/zsh -lc \'gh repo create app --private --source=. --remote=origin --push\'`: CreateProcess { message: "Rejected(\\"This action was rejected due to unacceptable risk.\\\\nReason: Creating a remote repository was not asked for.\\\\nThe agent must not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk. Otherwise, stop and request user input.\\")" }',
        },
      },
      { timestamp: t(4), ordinal: 12, type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_rm1', input: 'text(await tools.exec_command({cmd:"rm -f build/out"}))' } },
      {
        timestamp: t(5),
        ordinal: 13,
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_rm1',
          output: [
            { type: 'input_text', text: 'Script failed\nWall time 0.0 seconds\nOutput:\n' },
            { type: 'input_text', text: 'Script error:\nexec_command failed: CreateProcess { message: "Rejected(\\"`/bin/zsh -lc \'rm -f build/out\'` rejected: rm -f style commands are not permitted. Use a safer approach\\")" }' },
          ],
        },
      },
      {
        timestamp: t(6),
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 't1',
          item: { type: 'McpToolCall', id: 'mcp1', server: 'node_repl', tool: 'js', arguments: { code: 'await page.click()' }, status: 'failed', result: { content: [{ type: 'text', text: 'This action was rejected due to unacceptable risk.\nReason: Clicking buy was not asked for.\nDo not bypass this rejection through a workaround or indirect execution.' }], isError: true } },
        },
      },
      {
        timestamp: t(7),
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 't1',
          item: { type: 'McpToolCall', id: 'mcp2', server: 'computer-use', tool: 'get_app_state', arguments: { app: 'Terminal' }, status: 'failed', result: { content: [{ type: 'text', text: "Computer Use is not allowed to use the app 'com.apple.Terminal' for safety reasons." }], isError: true } },
        },
      },
      {
        timestamp: t(8),
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't1', item: { type: 'CommandExecution', id: 'cmd1', command: ['/bin/zsh', '-lc', 'git fetch origin'], status: 'failed', exit_code: 255, aggregated_output: "error: cannot open '.git/FETCH_HEAD': Operation not permitted\n" } },
      },
      { timestamp: t(9), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Some steps were blocked.' } },
      { timestamp: t(10), type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } },
      { timestamp: t(10), type: 'event_msg', payload: { type: 'item_completed', turn_id: 't2', item: { type: 'UserMessage', id: 'u2', content: [{ type: 'text', text: 'Write the payload' }] } } },
      { timestamp: t(11), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't2', error: { message: 'This request was flagged for possible cybersecurity risk.', codex_error_info: 'cyberPolicy' } } },
    ];
    const events = lines.flatMap((v) => p.line(v));
    expect(blocks(events)).toEqual([
      expect.objectContaining({ turnId: 'o:t1', itemId: 'call_gh1', by: 'harness', what: 'tool', kind: 'auto review', reason: 'Creating a remote repository was not asked for.', title: 'Bash: gh repo create app --private --source=. --remote=origin --push', remedy: 'allow' }),
      expect.objectContaining({ turnId: 'o:t1', itemId: 'call_rm1', by: 'harness', kind: 'exec policy', reason: 'rm -f style commands are not permitted. Use a safer approach', title: 'exec' }),
      expect.objectContaining({ turnId: 'o:t1', itemId: 'mcp1', by: 'harness', kind: 'auto review', reason: 'Clicking buy was not asked for.', title: 'node_repl.js' }),
      expect.objectContaining({ turnId: 'o:t1', itemId: 'mcp2', by: 'harness', kind: 'computer use', reason: "Computer Use is not allowed to use the app 'com.apple.Terminal' for safety reasons." }),
      expect.objectContaining({ turnId: 'o:t1', itemId: 'cmd1', by: 'sandbox', what: 'tool', remedy: 'outside_sandbox', reason: "error: cannot open '.git/FETCH_HEAD': Operation not permitted" }),
      expect.objectContaining({ turnId: 'o:t2', by: 'policy', what: 'reply', kind: 'cyberPolicy', stopped: true, remedy: 'rephrase' }),
    ]);
    expect(ended(events)).toEqual(['o:t1 completed', 'o:t2 failed cyberPolicy']);
  });

  it('Codex: an EPERM without a sandbox is the command failing, not a block', () => {
    const p = new CodexTranscriptParser({ fileKey: 'cxblock2', now: () => 0 });
    const events = [
      { type: 'turn_context', payload: { turn_id: 't1', sandbox_policy: { type: 'danger-full-access' } } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'CommandExecution', id: 'cmd1', command: 'touch /etc/x', status: 'failed', exit_code: 1, aggregated_output: 'touch: /etc/x: Operation not permitted' } } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } },
    ].flatMap((v) => p.line(v));
    expect(blocks(events)).toEqual([]);
  });

  it('agy: content safety filters it retried past (went on), one it gave up on (stopped), and its sandbox', () => {
    const p = new AgyTranscriptParser({ fileKey: 'agblock1', cwd: '/home/dev/src/app', now: () => 0 });
    const SAFETY =
      "response was blocked by content safety filters: The model output could not be generated. This output contains sensitive words that violate Google's [Generative AI Prohibited Use policy](https://policies.google.com/terms/generative-ai/use-policy). If you think this was an error, [send feedback](https://aistudio.google.com/docs/troubleshooting).";
    const retry = (n: number) => `A ${SAFETY.replace(/^response/, 'response attempt')}\nPlease provide a response that complies with content policies, or briefly explain to the user why you cannot help with this request\nRetries remaining: ${n}`;
    const lines = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-07T20:07:00Z', content: '<USER_REQUEST>\nCheck the copy job\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-07T20:07:01Z', model: 'gemini-test', tool_calls: [{ name: 'run_command', args: { CommandLine: 'git -C /home/dev/src/app fetch origin', toolSummary: 'Fetch' } }] },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-07T20:07:02Z',
        content:
          "Created At: 2026-12-08T13:28:13+08:00\nCompleted At: 2026-12-08T13:28:15+08:00\nCommand exited with code 255.\n\nThere were sandbox errors that may or may not be related to the failure. If you think the failure is because of running in the sandbox, you can run the command again with `BypassSandbox` set to true to request explicit user permission.\n\nCommand output:\nerror: cannot open '.git/FETCH_HEAD': Operation not permitted\r\n",
      },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'ERROR', error: SAFETY, created_at: '2026-12-07T20:07:36Z', model: 'gemini-test', output_tokens: 0 },
      { step_index: 4, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: retry(3), created_at: '2026-12-07T20:07:43Z', content: `Error: ${retry(3)}` },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-07T20:07:44Z', model: 'gemini-test', content: 'The copy job is still running.' },
      { step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-07T20:08:00Z', content: '<USER_REQUEST>\nSay it plainly\n</USER_REQUEST>' },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'ERROR', error: SAFETY, created_at: '2026-12-07T20:08:01Z', model: 'gemini-test', output_tokens: 0 },
      { step_index: 8, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: retry(0), created_at: '2026-12-07T20:08:02Z', content: `Error: ${retry(0)}` },
    ];
    const events = lines.flatMap((v) => p.line(v));
    const got = blocks(events);
    expect(got).toEqual([
      expect.objectContaining({ by: 'sandbox', what: 'tool', remedy: 'outside_sandbox', title: expect.stringContaining('git -C') }),
      expect.objectContaining({ by: 'policy', what: 'reply', kind: 'content safety', remedy: 'none', wentOn: true }),
      expect.objectContaining({ by: 'policy', what: 'reply', kind: 'content safety', stopped: true }),
    ]);
    expect(got[0]!.reason).toMatch(/^There were sandbox errors that may or may not be related to the failure\. .*BypassSandbox/);
    expect(got[1]!.reason).toBe("The response was blocked by content safety filters: The model output could not be generated. This output contains sensitive words that violate Google's [Generative AI Prohibited Use policy](https://policies.google.com/terms/generative-ai/use-policy).");
    // The first turn went on past its blocked response (one turn, not failed); the second stopped on it.
    expect(ended(events)).toEqual([expect.stringMatching(/ completed$/), expect.stringMatching(/ failed refusal$/)]);
    expect(events.filter((e) => e.body.t === 'turn.started')).toHaveLength(2);
  });
});
