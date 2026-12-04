import { describe, expect, it } from 'vitest';
import { createdBy, createdInputId, createdSessionKey } from '../src/session-create.js';

/*
 * What a create derives from its caller and `opId` (feature `session.create.place`, INVARIANTS
 * PL-5): a minted key, and for a key the caller named, who made it, so only the same principal's
 * retry of the same `opId` finds that session again; anyone else's create is `session_exists`.
 */

describe('session.create keys', () => {
  it('a minted key and a named key\'s maker are fixed by the principal and the opId, and differ for any other #PL-5', () => {
    expect(createdSessionKey('coder', 'external:display', 'op-1')).toMatch(/^s:coder:[a-z2-7]{12}$/);
    expect(createdSessionKey('coder', 'external:display', 'op-1')).toBe(createdSessionKey('coder', 'external:display', 'op-1'));
    expect(createdBy('external:display', 'op-1')).toBe(createdBy('external:display', 'op-1'));
    expect(createdBy('external:display', 'op-1')).not.toBe(createdBy('fake:alice', 'op-1'));
    expect(createdBy('external:display', 'op-1')).not.toBe(createdBy('external:display', 'op-2'));
    // Principal and opId stay apart, whatever they hold.
    expect(createdBy('a', 'b\u0000c')).not.toBe(createdBy('a\u0000b', 'c'));
    expect(createdInputId('display:x')).toBe(createdInputId('display:x'));
  });
});
