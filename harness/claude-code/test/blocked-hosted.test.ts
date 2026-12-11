import { describe, expect, it } from 'vitest';
import { collectUntil, input, isTurnCompleted, sdk } from './fake-query.js';
import { setup, uuidOf } from './claude-code-helpers.js';

/*
 * A hosted session's blocks by Claude Code's own side (feature `notice.blocked`): the same notice a
 * followed session's transcript gives (observe/parse-claude.ts), from the SDK's messages.
 */
const blocked = (evs: { body: { t: string; code?: string; blocked?: unknown }; itemId?: string; turnId?: string }[]) =>
  evs.filter((e) => e.body.t === 'notice' && e.body.code === 'blocked').map((e) => ({ turnId: e.turnId, itemId: e.itemId, ...(e.body.blocked as object) }));

describe('blocks by Claude Code in a hosted session (notice.blocked)', () => {
  it('a PreToolUse hook denies a call: its item is declined and one blocked notice follows it', async () => {
    const { s, q, it, give } = await setup({}, { firstByteTimeoutMs: 0, idleTimeoutMs: 0 });
    give('t1', 'a');
    await s.startTurn('t1', [input('a', 'push it')]);
    q.push(
      sdk.init(),
      sdk.toolUse('toolu_p1', 'Bash', { command: 'git push origin main' }),
      sdk.toolResult('toolu_p1', 'PreToolUse:Bash hook error: pushing to main is not allowed here', true),
      sdk.text('m2', 'A hook stopped the push.'),
      sdk.result({ uuids: [uuidOf(q, 0)], result: 'A hook stopped the push.' }),
    );
    const evs = await collectUntil(it, isTurnCompleted);
    expect(blocked(evs)).toEqual([
      { turnId: 't1', itemId: 'toolu_p1', by: 'hook', what: 'tool', kind: 'PreToolUse:Bash hook', reason: 'pushing to main is not allowed here', title: 'Bash: git push origin main', remedy: 'change_hook' },
    ]);
    const done = evs.filter((e) => e.body.t === 'item.completed' && (e.body as { item: { itemId: string } }).item.itemId === 'toolu_p1');
    expect((done.at(-1)!.body as { item: { status: string } }).item.status).toBe('declined');
  });

  it('a refusal that fell back to another model is told once, as gone on; one it gave up on, once, as stopped', async () => {
    const { s, q, it, give } = await setup({}, { firstByteTimeoutMs: 0, idleTimeoutMs: 0 });
    const refused = (id: string) => ({
      ...sdk.assistant(id, [{ type: 'text', text: "I can't help with that request." }]),
      message: { id, role: 'assistant', content: [{ type: 'text', text: "I can't help with that request." }], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: "blocked under Anthropic's Usage Policy." } },
    });
    give('t1', 'a');
    await s.startTurn('t1', [input('a', 'write the exploit test')]);
    q.push(
      sdk.init(),
      refused('m1'),
      sdk.system('informational', { content: "Test 1's safeguards stopped the response above · continuing once with that noted" }),
      sdk.system('model_refusal_fallback', { trigger: 'refusal', direction: 'retry', scope: 'session', original_model: 'claude-opus-5-5', fallback_model: 'claude-sonnet-5-5', content: 'Safeguards flagged this message. Switched to Sonnet 5.5.\n\nDetails: `[cyber]`', apiRefusalCategory: 'cyber' }),
      sdk.text('m2', 'Here is the test.'),
      sdk.result({ uuids: [uuidOf(q, 0)], result: 'Here is the test.' }),
    );
    const one = await collectUntil(it, isTurnCompleted);
    expect(blocked(one)).toEqual([expect.objectContaining({ turnId: 't1', by: 'policy', what: 'reply', kind: 'cyber', reason: 'Safeguards flagged this message. Switched to Sonnet 5.5.', remedy: 'none', wentOn: true })]);

    give('t2', 'b');
    await s.startTurn('t2', [input('b', 'again')]);
    q.push(
      refused('m3'),
      refused('m4'),
      sdk.system('model_refusal_no_fallback', { original_model: 'claude-opus-5-5', content: '' }),
      {
        ...sdk.assistant('syn1', [{ type: 'text', text: "API Error: Test 1's safeguards flagged this message (https://www.anthropic.com/legal/aup).\n\nDouble press esc to edit your last message." }]),
        message: { id: 'syn1', model: '<synthetic>', role: 'assistant', stop_reason: 'refusal', content: [{ type: 'text', text: "API Error: Test 1's safeguards flagged this message (https://www.anthropic.com/legal/aup).\n\nDouble press esc to edit your last message." }] },
        error: 'invalid_request',
        is_api_error_message: true,
      },
      sdk.result({ uuids: [uuidOf(q, 1)], is_error: true, stop_reason: 'refusal', result: "API Error: Test 1's safeguards flagged this message" }),
    );
    const two = await collectUntil(it, isTurnCompleted);
    expect(blocked(two)).toEqual([expect.objectContaining({ turnId: 't2', by: 'policy', what: 'reply', kind: 'cyber', stopped: true, reason: "API Error: Test 1's safeguards flagged this message (https://www.anthropic.com/legal/aup)." })]);
  });
});
