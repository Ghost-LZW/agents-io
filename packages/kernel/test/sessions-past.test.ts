import { describe, expect, it } from 'vitest';
import { decodePastCursor, encodePastCursor, hostedPastId, inPastDir, mergePast, nativeBefore, nativePastId, pastAfter, pastWhen, type PastItem, type PastPos, type PastSource } from '../src/sessions-past.js';

/*
 * The listing of earlier sessions (feature `sessions.past`, INVARIANTS PL-10): one order for every
 * source, an opaque cursor, and pages that together are the one big page.
 */

const item = (lastAt: number, id: string): PastItem => ({ pos: { lastAt, id }, entry: { machine: 'local', lastAt } });

/** A source over a sorted list, answering at most `chunk` at a time after the listing's cursor. */
function source(all: PastItem[], before: PastPos | undefined, chunk = 2): PastSource {
  let at = before;
  return {
    fill: async (want) => {
      const rest = all.filter((x) => !at || pastAfter(x.pos, at));
      const items = rest.slice(0, Math.min(want, chunk));
      if (items.length) at = items.at(-1)!.pos;
      return { items, done: rest.length <= items.length };
    },
  };
}

describe('sessions.past listing', () => {
  it('one order (newest first, then id), a cursor only this daemon gives, and each harness\'s own position for it #PL-10', () => {
    const c = encodePastCursor({ lastAt: 5, id: hostedPastId('s:a') });
    expect(c.startsWith('c_')).toBe(true);
    expect(decodePastCursor(c)).toEqual({ lastAt: 5, id: 'h:s:a' });
    for (const bad of ['x', 'c_', 'c_!!', `c_${Buffer.from('{"t":"1","i":"h:x"}').toString('base64url')}`, `c_${Buffer.from('{"t":1,"i":"zz"}').toString('base64url')}`]) expect(decodePastCursor(bad)).toBeUndefined();
    expect(pastAfter({ lastAt: 4, id: 'a' }, { lastAt: 5, id: 'z' })).toBe(true);
    expect(pastAfter({ lastAt: 5, id: 'b' }, { lastAt: 5, id: 'a' })).toBe(true);
    expect(pastAfter({ lastAt: 5, id: 'a' }, { lastAt: 5, id: 'a' })).toBe(false);
    // A harness's cursor: its own id for its kind's position; all or none of its sessions at that time otherwise.
    expect(nativeBefore('codex', { lastAt: 5, id: nativePastId('codex', 'u1') })).toEqual({ lastAt: 5, id: 'u1' });
    expect(nativeBefore('codex', { lastAt: 5, id: hostedPastId('s') })).toEqual({ lastAt: 5, id: '' });
    expect(nativeBefore('claude-code', { lastAt: 5, id: nativePastId('codex', 'u1') })).toEqual({ lastAt: 5, id: '￿' });
    expect(nativeBefore('codex', { lastAt: 5, id: nativePastId('claude-code', 'u1') })).toEqual({ lastAt: 5, id: '' });
    expect(inPastDir('~/a/b', '~/a', true)).toBe(true);
    expect(inPastDir('~/a/b', '~/a', false)).toBe(false);
    expect(inPastDir('~/a-b', '~/a', true)).toBe(false);
    expect(inPastDir('~/a/', '~/a', false)).toBe(true);
    const now = new Date(2026, 11, 5, 12, 0).getTime();
    expect(pastWhen(new Date(2026, 11, 5, 10, 2).getTime(), now)).toBe('today 10:02');
    expect(pastWhen(new Date(2026, 11, 4, 18, 40).getTime(), now)).toBe('yesterday 18:40');
    expect(pastWhen(new Date(2026, 11, 1, 16, 40).getTime(), now)).toBe('12-01 16:40');
    expect(pastWhen(new Date(2025, 11, 1, 16, 40).getTime(), now)).toBe('2025-12-01');
  });

  it('pages merged from several sources, each asked from the cursor, together are the one big page; a source that fails is left out and said #PL-10', async () => {
    const a = [item(9, 'h:a'), item(7, 'h:b'), item(7, 'h:c'), item(3, 'h:d'), item(1, 'h:e')];
    const b = [item(9, 'n:codex:1'), item(8, 'n:codex:2'), item(7, 'n:codex:0'), item(2, 'n:codex:3')];
    const c = [item(10, 'n:x:1'), item(7, 'n:x:1'), item(7, 'n:x:2')];
    const big = await mergePast([source(a, undefined, 100), source(b, undefined, 100), source(c, undefined, 100)], 100);
    expect(big.more).toBe(false);
    expect(big.items.map((x) => `${x.pos.lastAt}${x.pos.id}`)).toEqual(['10n:x:1', '9h:a', '9n:codex:1', '8n:codex:2', '7h:b', '7h:c', '7n:codex:0', '7n:x:1', '7n:x:2', '3h:d', '2n:codex:3', '1h:e']);
    for (const limit of [1, 2, 3, 5]) {
      const pages: string[] = [];
      let before: PastPos | undefined;
      for (let n = 0; n < 20; n++) {
        const r = await mergePast([source(a, before), source(b, before), source(c, before)], limit);
        pages.push(...r.items.map((x) => `${x.pos.lastAt}${x.pos.id}`));
        if (!r.more || !r.items.length) break;
        before = r.items.at(-1)!.pos;
      }
      expect(pages).toEqual(big.items.map((x) => `${x.pos.lastAt}${x.pos.id}`));
    }
    const failed: string[] = [];
    const broken: PastSource = { fill: async () => Promise.reject(new Error('unreadable')) };
    const r = await mergePast([source(a, undefined), broken], 3, (i, e) => failed.push(`${i}: ${e.message}`));
    expect(r.items.map((x) => x.pos.id)).toEqual(['h:a', 'h:b', 'h:c']);
    expect(failed).toEqual(['1: unreadable']);
    // A source that gives nothing and never says it is done does not hold the page forever: it fails.
    const stuck: PastSource = { fill: async () => ({ items: [], done: false }) };
    const stuckFailed: number[] = [];
    expect(await mergePast([stuck], 3, (i) => stuckFailed.push(i))).toEqual({ items: [], more: false });
    expect(stuckFailed).toEqual([0]);
  });

  it('a source that gives nothing (all it looked at filtered out) several fills in a row is asked again, not taken as done #PL-10', async () => {
    // Three empty fills (rows of another agent, native sessions a hosted one was bound to), then the rest.
    const rest = [item(5, 'h:x'), item(4, 'h:y'), item(3, 'h:z')];
    let fills = 0;
    const filtered: PastSource = {
      fill: async () => {
        fills++;
        if (fills <= 3) return { items: [], done: false };
        return { items: rest.splice(0, 2), done: rest.length === 0 };
      },
    };
    const r = await mergePast([filtered, source([item(6, 'n:codex:1')], undefined)], 10);
    expect(r.items.map((x) => x.pos.id)).toEqual(['n:codex:1', 'h:x', 'h:y', 'h:z']);
    expect(r.more).toBe(false);
    // With a page that fills before the source is done: more, and the cursor is the last entry.
    rest.push(item(5, 'h:x'), item(4, 'h:y'), item(3, 'h:z'));
    fills = 0;
    const page = await mergePast([filtered], 2);
    expect(page.items.map((x) => x.pos.id)).toEqual(['h:x', 'h:y']);
    expect(page.more).toBe(true);
  });
});
