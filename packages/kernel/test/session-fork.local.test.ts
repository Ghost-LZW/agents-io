import { it, expect } from 'vitest';
import type { SessionEvent } from '@agents-io/protocol';
import { forkInput } from '../src/session-fork.js';

it('edits a legacy terminal prompt at its item without copying the replaced text or a sender from another session', () => {
  const args = { sessionKey: 's:terminal', seq: 2, text: 'replacement', mode: 'edit' as const, opId: 'new' };
  const event = (turnId: string, from?: string) => ({
    seq: 2, turnId, audience: 'transcript', level: 'primary',
    body: { t: 'item.completed', item: { itemId: 'u', type: 'user_message', title: 'old', ...(from ? { from: { id: from } } : {}) } },
  } as unknown as SessionEvent);
  expect(forkInput([event('o:turn')], args, '/home')?.content).toEqual([{ type: 'text', text: 'replacement' }]);
  expect(forkInput([event('o:turn', 'another')], args, '/home')).toBeUndefined();
  expect(forkInput([event('normal')], args, '/home')).toBeUndefined();
});
