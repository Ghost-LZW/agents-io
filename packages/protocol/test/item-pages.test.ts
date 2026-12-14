import { expect, it } from 'vitest';
import { expandClaimedItem, readCliItems, readItemPages, type IoItemRecord, type ItemsListAnswer } from '../src/items.js';

const id = 'li:li_test';
const page = (body: string, bodyNext?: number, atId = id, kind = 'tell'): ItemsListAnswer => ({
  items: [{ id: atId, kind, body, bodyNext } as IoItemRecord],
  hasMore: false,
});

it('rejects partial or unrelated continuations and keeps the retry reference after an explicit claim', async () => {
  for (const bad of [
    page('late', 0), page('late', 1), page('late', 8), page('', 3),
    page('tail', undefined, 'li:another'), page('tail', undefined, id, 'ask'),
    { items: [], hasMore: false }, { items: [...page('a').items, ...page('b').items], hasMore: false },
  ]) {
    await expect(readItemPages({ originalId: id }, async (q) => !q.bodyOffset ? page('🚀', 2) : bad)).rejects.toThrow(/original message/);
  }
  const item = { id: 'li_test', bodyRef: id };
  await expandClaimedItem(item, async (q) => {
    if (q.bodyOffset) throw new Error('offline');
    return page('🚀', 2);
  });
  expect(item).toEqual({ id: 'li_test', bodyRef: id });
});

it('keeps scope and filters fixed across pages and returns one complete record', async () => {
  const q = { originalId: id, sessionKey: 's:client', since: 2 };
  const result = await readItemPages(q, async (part) => {
    expect(part).toMatchObject(q);
    switch (part.bodyOffset) {
      case undefined: return page('🚀', 2);
      case 2: return page('一\n', 4);
      case 4: return page('终');
      default: throw new Error('wrong offset');
    }
  });
  expect(result.items).toStrictEqual([{ id, kind: 'tell', body: '🚀一\n终' }]);
  expect(q).not.toHaveProperty('bodyOffset');
});

it('keeps batch scope and envelope metadata without carrying a cursor or a partial result', async () => {
  const ids = ['li:li_0123456789ab', 'li:li_abcdef012345'];
  const places = [{ channel: 'test', account: 'a' }];
  const accounts = [{ channel: 'test', account: 'a', at: 1 }];
  const result = await readCliItems({ sessionKey: 's:reader' }, ids, async q => {
    expect(q.sessionKey).toBe('s:reader');
    return { ...page('same', undefined, q.originalId), nextCursor: 'unused', ...(q.originalId === ids[0] ? { places } : { accounts }) };
  });
  expect(result).toEqual({ items: ids.map(id => ({ id, kind: 'tell', body: 'same' })), hasMore: false, places, accounts });
  await expect(readCliItems({}, ids, async q => {
    if (q.bodyOffset) return { items: [], hasMore: false };
    return page('part', q.originalId === ids[1] ? 4 : undefined, q.originalId);
  })).rejects.toThrow('Incomplete original message');
});
