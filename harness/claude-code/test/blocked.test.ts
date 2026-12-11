import { describe, expect, it } from 'vitest';
import { blockedNotice } from '@agents-io/protocol';
import { claudeRefusalSystem, claudeToolBlock } from '../src/blocked.js';

/* Claude Code's own blocks, from the words and fields it writes (real wording, feature `notice.blocked`). */
describe('claudeToolBlock', () => {
  it('a hook, a deny rule, its safety check and auto mode are its side; a person, a permission callback and an interrupt are not', () => {
    expect(claudeToolBlock({ text: 'PreToolUse:Bash hook error: no pushes to main', isError: true })).toEqual({ by: 'hook', kind: 'PreToolUse:Bash hook', reason: 'no pushes to main' });
    expect(claudeToolBlock({ text: 'Permission to use Bash with command rm -rf build has been denied.', isError: true, denialKind: 'permission-rule' })).toEqual({
      by: 'harness',
      kind: 'permission rule',
      reason: 'Permission to use Bash with command rm -rf build has been denied.',
    });
    expect(claudeToolBlock({ text: 'Permission for this action has been denied by the auto mode classifier. Reason: it deletes data.', isError: true, denialKind: 'automode-deny' })).toMatchObject({ by: 'harness', kind: 'auto mode' });
    expect(claudeToolBlock({ text: 'Operation not permitted', isError: true, decision: { decision: 'reject', source: 'sandbox', reasonCode: 'sandbox:write' } })).toMatchObject({ by: 'sandbox' });
    expect(claudeToolBlock({ text: "The user doesn't want to proceed with this tool use.", isError: true, denialKind: 'user-rejected' })).toBeUndefined();
    expect(claudeToolBlock({ text: 'denied by probe', isError: true, denialKind: 'permission-rule', decision: { decision: 'reject', source: 'user_reject', reasonCode: 'unknown' } })).toBeUndefined();
    expect(claudeToolBlock({ text: 'Interrupted: the response that made this tool call was stopped by a safety classifier while the call was running', isError: true, denialKind: 'interrupted' })).toBeUndefined();
    expect(claudeToolBlock({ text: 'Exit code 1\nnpm ERR! missing script', isError: true })).toBeUndefined();
    expect(claudeToolBlock({ text: 'PreToolUse:Bash hook error: x', isError: false })).toBeUndefined();
  });

  it('does not call an accepted-but-failed command a permission block (bypass mode stamps accept/config/mode)', () => {
    // Claude Code 2.1 writes this permissionDecision on every bypass-mode Bash result,
    // including non-zero exits (failing pytest, signal 139). Keying on source === 'config'
    // alone turned ordinary test failures into false "permission rule" cards.
    const acceptedMode = { decision: 'accept', source: 'config', reasonType: 'mode' };
    expect(
      claudeToolBlock({ text: 'Exit code 2\n============================= test session starts =============================', isError: true, decision: acceptedMode }),
    ).toBeUndefined();
    expect(
      claudeToolBlock({ text: 'Exit code 139\nSegmentation fault', isError: true, decision: acceptedMode }),
    ).toBeUndefined();
    expect(
      claudeToolBlock({ text: 'Exit code 1\nFAILED tests/test_x.py', isError: true, denialKind: undefined, decision: acceptedMode }),
    ).toBeUndefined();
    // A genuine config deny still classifies, whether it reports reject or omits decision.
    expect(
      claudeToolBlock({ text: 'Permission to use Bash with command rm -rf / has been denied.', isError: true, denialKind: 'permission-rule', decision: { decision: 'reject', source: 'config' } }),
    ).toMatchObject({ by: 'harness', kind: 'permission rule' });
    expect(
      claudeToolBlock({ text: 'Permission for this command was denied by a deny rule.', isError: true, decision: { decision: 'deny', source: 'config', reasonType: 'rule' } }),
    ).toMatchObject({ by: 'harness', kind: 'permission rule' });
  });
});

describe('claudeRefusalSystem', () => {
  it('a fallback went on (its own words, no remedy needed); a give-up stopped', () => {
    expect(
      claudeRefusalSystem({
        type: 'system',
        subtype: 'model_refusal_fallback',
        content: "Test 1's safeguards flagged this message. Switched to Test 0. Send feedback with /feedback\n\nDetails: `[cyber]`",
        fallbackModel: 'claude-test-0',
        apiRefusalCategory: 'cyber',
        apiRefusalExplanation: "blocked under Anthropic's Usage Policy.",
      }),
    ).toEqual({ by: 'policy', what: 'reply', kind: 'cyber', reason: "Test 1's safeguards flagged this message. Switched to Test 0. Send feedback with /feedback", remedy: 'none', wentOn: true });
    expect(claudeRefusalSystem({ type: 'system', subtype: 'model_refusal_no_fallback', content: '', apiRefusalCategory: null, apiRefusalExplanation: null })).toEqual({ by: 'policy', what: 'reply', stopped: true });
    expect(claudeRefusalSystem({ type: 'system', subtype: 'informational', content: 'continuing once' })).toBeUndefined();
  });
});

describe('blockedNotice', () => {
  it('bounds the words, fills the remedy from who blocked, and says it in one plain line', () => {
    const n = blockedNotice({ by: 'hook', what: 'tool', title: 'Bash:   git\npush', reason: `${'x'.repeat(2500)}` });
    expect(n.code).toBe('blocked');
    expect(n.blocked.remedy).toBe('change_hook');
    expect(n.blocked.title).toBe('Bash: git push');
    expect(n.blocked.reason!.length).toBe(2000);
    expect(n.message.startsWith('Bash: git push blocked by a hook: ')).toBe(true);
    expect(blockedNotice({ by: 'policy', what: 'reply' }).message).toBe("the reply blocked by the model's usage policy");
  });
});
