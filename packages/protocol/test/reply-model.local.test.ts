import { describe, expect, it } from 'vitest';
import { withReplyModel } from '../src/index.js';

describe('withReplyModel', () => {
  it("stamps the agent's own text and items, never a person's message, a note or another body", () => {
    expect(withReplyModel({ t: 'text.snapshot', text: 'hi', final: false }, 'claude-opus-5-5')).toEqual({ t: 'text.snapshot', text: 'hi', final: false, model: 'claude-opus-5-5' });
    const call = { itemId: 'i1', type: 'command' as const, title: 'Bash: ls', status: 'running' as const };
    expect(withReplyModel({ t: 'item.started', item: call }, 'gpt-6.1-sol')).toEqual({ t: 'item.started', item: { ...call, model: 'gpt-6.1-sol' } });
    const prompt = { itemId: 'u1', type: 'user_message' as const, title: 'hello', status: 'completed' as const };
    expect(withReplyModel({ t: 'item.completed', item: prompt }, 'gpt-6.1-sol')).toEqual({ t: 'item.completed', item: prompt });
    const notice = { t: 'notice' as const, code: 'other', message: 'x' };
    expect(withReplyModel(notice, 'gpt-6.1-sol')).toBe(notice);
  });

  it('keeps a model the body names, and adds none that is unknown or a stand-in', () => {
    const own = { t: 'text.snapshot' as const, text: 'hi', final: true, model: 'claude-opus-5-5' };
    expect(withReplyModel(own, 'claude-sonnet-4-5')).toBe(own);
    const bare = { t: 'text.snapshot' as const, text: 'hi', final: true };
    expect(withReplyModel(bare, undefined)).toBe(bare);
    expect(withReplyModel(bare, ' ')).toBe(bare);
    expect(withReplyModel(bare, '<synthetic>')).toBe(bare);
  });
});
