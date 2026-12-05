import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { REF_HANDLE } from '@agents-io/protocol';
import { RefHandles, newHandle, targetName } from '../src/refs.js';

/*
 * Handles (docs/design/session-references §3.4; INVARIANTS RF-9): one per (holder, target), no
 * content in a row, bounded by count (least recently used first) and by age since last use.
 */

describe('refs: handles', () => {
  it('one per (holder, target): the same holder reading the same target again gets the same handle; another holder or target another; a row names the target, nothing else #RF-9', () => {
    const db = new DatabaseSync(':memory:');
    const refs = new RefHandles(db);
    const a = refs.mint('person:me', { session: 's:dev:k1' });
    expect(a).toMatch(REF_HANDLE);
    expect(refs.mint('person:me', { session: 's:dev:k1' })).toBe(a);
    const b = refs.mint('person:other', { session: 's:dev:k1' });
    const c = refs.mint('person:me', { machine: 'local', kind: 'k', nativeId: 'n1' });
    expect(new Set([a, b, c]).size).toBe(3);
    expect(refs.count()).toBe(3);
    expect(refs.get(a)).toMatchObject({ id: a, holder: 'person:me', target: { session: 's:dev:k1' } });
    expect(refs.get('rf_0000000000')).toBeUndefined();
    // The table holds names only: its columns are the handle, the holder, the target and two times.
    const cols = (db.prepare('PRAGMA table_info(refs)').all() as { name: string }[]).map((x) => x.name);
    expect(cols).toEqual(['id', 'holder', 'target', 'target_json', 'created_at', 'last_used_at']);
    expect(targetName({ machine: 'local', kind: 'k', nativeId: 'n1' })).toBe('native:local/k/n1');
    for (let i = 0; i < 50; i++) expect(newHandle()).toMatch(REF_HANDLE);
  });

  it('bounded: past the count the least recently used goes; past its age since last use a handle is gone and reading again mints a new one; a holder\'s handles go with it #RF-9', () => {
    let now = 1_000_000;
    const refs = new RefHandles(new DatabaseSync(':memory:'), { max: 3, keepDays: 1, now: () => now });
    const h = [1, 2, 3].map((n) => {
      now += 10;
      return refs.mint('person:me', { session: `s${n}` });
    });
    now += 10;
    refs.touch(h[0]!); // s1 used again: s2 is now the least recently used
    now += 10;
    const h4 = refs.mint('person:me', { session: 's4' });
    expect(refs.count()).toBe(3);
    expect(refs.get(h[1]!)).toBeUndefined();
    expect(refs.get(h[0]!)).toBeDefined();
    expect(refs.get(h4)).toBeDefined();
    // A day without use: gone; the same target read again gets a new handle.
    now += 86_400_000 + 1;
    expect(refs.get(h[0]!)).toBeUndefined();
    const again = refs.mint('person:me', { session: 's1' });
    expect(again).not.toBe(h[0]);
    expect(refs.count()).toBe(1);
    expect(refs.dropHolder('person:me')).toBe(1);
    expect(refs.count()).toBe(0);
  });
});
