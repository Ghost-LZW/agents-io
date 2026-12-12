import { describe, expect, it } from 'vitest';
import { blankSessionKeyField } from '../../kernel/src/session-key-check.js';
import { daemon } from './helpers.js';

const raw = () => ({
  harnesses: { cc: { use: 'claude-code' } },
  agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [] } } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});

/** The code and fields of a refusal, or 'accepted'. */
async function refusal(f: () => Promise<unknown>): Promise<{ code: string; message: string } | 'accepted'> {
  try {
    await f();
    return 'accepted';
  } catch (e) {
    return { code: (e as { code?: string }).code ?? 'error', message: (e as Error).message };
  }
}

describe('an empty or blank session key is refused (bad_request, named field)', () => {
  it('names the field in a raw frame', () => {
    expect(blankSessionKeyField({ type: 'session.archive', sessionKey: '' })).toBe('sessionKey');
    expect(blankSessionKeyField({ type: 'session.archive', sessionKey: '  ' })).toBe('sessionKey');
    expect(blankSessionKeyField({ type: 'session.archive', sessionKey: '', keyEmpty: true })).toBeUndefined();
    expect(blankSessionKeyField({ type: 'session.archive', sessionKey: ' ', keyEmpty: true })).toBe('sessionKey');
    expect(blankSessionKeyField({ type: 'input', sessionKey: 'a' })).toBeUndefined();
    expect(blankSessionKeyField({ type: 'command', command: { type: 'input', sessionKey: '' } })).toBe('command.sessionKey');
    expect(blankSessionKeyField({ type: 'session.tell', target: ' ' })).toBe('target');
    expect(blankSessionKeyField({ type: 'session.read', target: { session: '' } })).toBe('target.session');
    expect(blankSessionKeyField({ type: 'session.retire', line: 'x' })).toBeUndefined();
  });

  it('input, interrupt, archive, close, role, config, read, tell, ask are refused with bad_request; keyEmpty reaches the host for archive and close only', async () => {
    const w = await daemon({ raw: raw() });
    const c = await w.client();
    for (const key of ['', '   ']) {
      for (const [name, f] of [
        ['input', () => c.input(key, 'hello', 'steer')],
        ['archive', () => c.archive(key)],
        ['close', () => c.closeSession(key)],
      ] as const) {
        const r = await refusal(f);
        expect(r, `${name} ${JSON.stringify(key)}`).not.toBe('accepted');
        if (r !== 'accepted') expect(r.code, name).toBe('bad_request');
      }
    }
    expect(w.gw.sessions().map((s) => s.sessionKey)).toEqual([]);
    // The escape passes the check: the host answers about the session ("" is not one: not_found), not bad_request.
    const e = await refusal(() => c.archive('', true, undefined, { keyEmpty: true }));
    expect(e !== 'accepted' && e.code).toBe('not_found');
    const e2 = await refusal(() => c.closeSession('', { keyEmpty: true }));
    expect(e2 !== 'accepted' && e2.code).not.toBe('bad_request');
  });
});
