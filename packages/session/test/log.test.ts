import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MemorySessionLog, SqliteSessionLog, type SessionLog } from '../src/index.js';
import { draft } from './helpers.js';


const run = { harness: 'fake', model: 'm', profile: 'bypass' };
const dir = mkdtempSync(join(tmpdir(), 'aio-session-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const impls: [string, () => SessionLog][] = [
  ['memory', () => new MemorySessionLog({ ephemeralRing: 3 })],
  ['sqlite', () => new SqliteSessionLog({ ephemeralRing: 3 })],
];

describe.each(impls)('%s log', (_name, make) => {
  it('keeps a native continuation holder in history only, even after adoption #RS-2', () => {
    const log = make();
    const owner = 'client:dispatcher';
    log.append('a', draft({ t: 'turn.started', initiator: 'harness', turnId: 'resume', inputIds: [], replyRoute: null, owner }));
    expect(log.read('a', 0)[0]?.body).toMatchObject({ owner });
    expect(log.snapshot('a').turn).not.toHaveProperty('owner');
    log.append('a', draft({ t: 'turn.adopted', turnId: 'resume', inputIds: [] }));
    expect(log.snapshot('a').turn).toMatchObject({ turnId: 'resume', replyRoute: null });
    expect(log.snapshot('a').turn).not.toHaveProperty('owner');
    log.append('b', draft({ t: 'turn.started', initiator: 'host', turnId: 'dispatch', inputIds: ['x'], replyRoute: null, owner }));
    log.append('b', draft({ t: 'turn.adopted', turnId: 'dispatch', inputIds: ['x'] }));
    expect(log.snapshot('b').turn).toMatchObject({ owner });
  });

  it('assigns gapless per-session seq to durable events only #LN-1', () => {
    const log = make();
    const a1 = log.append('a', draft({ t: 'session.state', state: 'running' }));
    const d = log.append('a', draft({ t: 'text.delta', delta: 'x', stream: 'answer' }));
    const a2 = log.append('a', draft({ t: 'headline', text: 'h' }));
    const b1 = log.append('b', draft({ t: 'session.state', state: 'idle' }));
    const a3 = log.append('a', draft({ t: 'headline', text: 'eph' }, { durability: 'ephemeral' }));
    expect([a1.seq, a2.seq, b1.seq]).toEqual([1, 2, 1]);
    // Ephemeral events carry the seq they follow and are never persisted.
    expect(d).toMatchObject({ seq: 1, durability: 'ephemeral', v: 1, sessionKey: 'a' });
    expect(a3).toMatchObject({ seq: 2, durability: 'ephemeral' });
    expect(log.read('a', 0).map((e) => e.seq)).toEqual([1, 2]);
    expect(log.read('a', 1).map((e) => e.seq)).toEqual([2]);
    expect(log.head('a')).toBe(2);
    expect(log.ephemeral('a').map((e) => e.body.t)).toEqual(['text.delta', 'headline']);
  });

  it('forces deltas ephemeral and other kinds durable whatever they claim #LN-1', () => {
    const log = make();
    log.append('a', draft({ t: 'text.delta', delta: 'x', stream: 'answer' }, { durability: 'durable' }));
    log.append('a', draft({ t: 'turn.started', turnId: 't', inputIds: [], replyRoute: null, run }, { durability: 'ephemeral' }));
    expect(log.read('a', 0).map((e) => e.body.t)).toEqual(['turn.started']);
  });

  it('keeps a bounded ephemeral ring #LN-1', () => {
    const log = make();
    for (let i = 0; i < 5; i++) log.append('a', draft({ t: 'text.delta', delta: String(i), stream: 'answer' }));
    expect(log.ephemeral('a').map((e) => (e.body as { delta: string }).delta)).toEqual(['2', '3', '4']);
  });

  it('folds a snapshot for late joiners #LN-1', () => {
    const log = make();
    log.append('a', draft({ t: 'input.admitted', inputId: 'i1', disposition: 'new_turn' }));
    log.append('a', draft({ t: 'input.admitted', inputId: 'i2', disposition: 'queued' }));
    log.append('a', draft({ t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null, run, owner: 'p' }, { harness: 'fake', generation: 1 }));
    log.append('a', draft({ t: 'text.delta', delta: 'Hel', stream: 'answer' }));
    log.append('a', draft({ t: 'text.delta', delta: 'lo', stream: 'answer' }));
    log.append('a', draft({ t: 'text.delta', delta: 'zzz', stream: 'reasoning' }));
    const item = { itemId: 'it1', type: 'command' as const, title: 'ls', status: 'running' as const };
    log.append('a', draft({ t: 'item.started', item }));
    log.append('a', draft({ t: 'item.started', item: { ...item, itemId: 'it2' } }));
    log.append('a', draft({ t: 'item.completed', item: { ...item, itemId: 'it2', status: 'completed' } }));
    log.append('a', draft({ t: 'plan.updated', steps: [{ text: 'a', status: 'in_progress' }] }));
    log.append('a', draft({ t: 'request.opened', requestId: 'r1', kind: 'tool_approval', title: 'rm', risk: {}, allowedDecisions: [], allowAlways: false, defaultDeny: true }));
    log.append('a', draft({ t: 'request.opened', requestId: 'r2', kind: 'question', title: 'q', risk: {}, allowedDecisions: [], allowAlways: false, defaultDeny: false }));
    log.append('a', draft({ t: 'request.resolved', requestId: 'r2', decision: null, by: 'timeout' }));
    const s = log.snapshot('a');
    expect(s).toMatchObject({
      seq: log.head('a'),
      harness: 'fake',
      generation: 1,
      state: 'running',
      turn: { turnId: 't1', owner: 'p', inputIds: ['i1'] },
      partialText: 'Hello',
      plan: [{ text: 'a', status: 'in_progress' }],
      queued: ['i2'],
    });
    expect(s.activeItems.map((i) => i.itemId)).toEqual(['it1']);
    expect(s.pendingRequests.map((r) => r.requestId)).toEqual(['r1']);

    log.append('a', draft({ t: 'turn.completed', turnId: 't1', status: 'completed' }));
    expect(log.snapshot('a')).toMatchObject({ state: 'idle', turn: null, activeItems: [], pendingRequests: [] });
  });
});

describe('memory log retention', () => {
  it('trims to `retain` and reports the floor #LN-1', () => {
    const log = new MemorySessionLog({ retain: 3 });
    for (let i = 0; i < 10; i++) log.append('a', draft({ t: 'headline', text: `h${i}` }));
    expect(log.floor('a')).toBe(7);
    expect(log.read('a', 0).map((e) => e.seq)).toEqual([8, 9, 10]);
    expect(log.snapshot('a')).toMatchObject({ seq: 10, headline: 'h9' });
  });
});

describe('sqlite log persistence', () => {
  it('survives reopen: head, events and fold are restored #LN-1 #RS-1', () => {
    const path = join(dir, 'reopen.db');
    const a = new SqliteSessionLog({ path });
    a.append('s', draft({ t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null, run }));
    a.append('s', draft({ t: 'text.delta', delta: 'lost', stream: 'answer' }));
    a.append('s', draft({ t: 'text.snapshot', text: 'kept', final: false }, { audience: 'answer' }));
    a.close();

    const b = new SqliteSessionLog({ path });
    expect(b.head('s')).toBe(2);
    expect(b.sessions()).toEqual(['s']);
    expect(b.snapshot('s')).toMatchObject({ turn: { turnId: 't1' }, partialText: 'kept' });
    expect(b.append('s', draft({ t: 'turn.completed', turnId: 't1', status: 'completed' })).seq).toBe(3);
    b.close();
  });

  it('a second writer of the same (session_key, seq) is refused by the primary key; the first event stays #LN-1', () => {
    const path = join(dir, 'two-writers.db');
    const a = new SqliteSessionLog({ path });
    const b = new SqliteSessionLog({ path });
    expect([a.head('s'), b.head('s')]).toEqual([0, 0]); // both believe seq 1 is next
    expect(a.append('s', draft({ t: 'headline', text: 'from a' })).seq).toBe(1);
    expect(() => b.append('s', draft({ t: 'headline', text: 'from b' }))).toThrow(/UNIQUE|PRIMARY KEY/i);
    expect(b.head('s')).toBe(0);
    const c = new SqliteSessionLog({ path });
    expect(c.read('s', 0).map((e) => [e.seq, (e.body as { text: string }).text])).toEqual([[1, 'from a']]);
    for (const l of [a, b, c]) l.close();
  });

  it('compacts old events into a stored snapshot #LN-1 #RS-1', () => {
    const path = join(dir, 'compact.db');
    const a = new SqliteSessionLog({ path });
    for (let i = 0; i < 6; i++) a.append('s', draft({ t: 'headline', text: `h${i}` }));
    a.append('s', draft({ t: 'plan.updated', steps: [{ text: 'x', status: 'pending' }] }));
    a.compact('s', 2);
    expect(a.floor('s')).toBe(5);
    expect(a.read('s', 0).map((e) => e.seq)).toEqual([6, 7]);
    a.close();
    const b = new SqliteSessionLog({ path });
    expect(b.floor('s')).toBe(5);
    expect(b.head('s')).toBe(7);
    expect(b.snapshot('s')).toMatchObject({ headline: 'h5', plan: [{ text: 'x' }] });
    b.close();
  });

  it('readBefore pages backwards in ascending seq order on both SqliteSessionLog and MemorySessionLog, and detects U20 checked turns #LN-1 #DL-7', () => {
    const path = join(dir, 'before.db');
    for (const log of [new MemorySessionLog(), new SqliteSessionLog({ path })]) {
      for (let i = 1; i <= 7; i += 1) log.append('s', draft({ t: 'headline', text: `h${i}` }));
      expect(log.hasChecked('s')).toBe(false);
      expect(log.readBefore('s', 8, 3)).toEqual({
        events: expect.arrayContaining([expect.objectContaining({ seq: 5 }), expect.objectContaining({ seq: 6 }), expect.objectContaining({ seq: 7 })]),
        more: true,
      });
      const p1 = log.readBefore('s', 8, 3);
      expect(p1.events.map((e) => e.seq)).toEqual([5, 6, 7]);
      expect(p1.more).toBe(true);
      const p2 = log.readBefore('s', 5, 3);
      expect(p2.events.map((e) => e.seq)).toEqual([2, 3, 4]);
      expect(p2.more).toBe(true);
      const p3 = log.readBefore('s', 2, 3);
      expect(p3.events.map((e) => e.seq)).toEqual([1]);
      expect(p3.more).toBe(false);
      expect(log.readBefore('s', 1, 3)).toEqual({ events: [], more: false });
      log.append('s', draft({ t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null, checked: true }));
      expect(log.hasChecked('s')).toBe(true);
      log.close?.();
    }
    // Reopening SQLite detects checked turns persisted before restart.
    const reopened = new SqliteSessionLog({ path });
    expect(reopened.hasChecked('s')).toBe(true);
    reopened.close();
  });

  it('readInputAdmitted returns exact parity via session_inputs fast path and fallback paths #TS-7', () => {
    const path = join(dir, 'admitted.db');
    const log = new SqliteSessionLog({ path });
    const origin = { kind: 'human' as const, principal: { id: 'local:me', labels: ['owner'] }, evidence: 'daemon' as const, via: 'local' };
    // Empty session and non-input events
    log.append('empty', draft({ t: 'headline', text: 'hello' }));
    expect(log.readInputAdmitted('empty', 0)).toEqual([]);

    // Standard queued + observe_only dispositions (indexed fast path)
    log.append('fast', draft({ t: 'headline', text: 'h1' }));
    const e1 = log.append(
      'fast',
      draft({
        t: 'input.admitted',
        inputId: 'in1',
        mode: 'queue',
        disposition: 'queued',
        input: { inputId: 'in1', origin, content: [{ type: 'text', text: 'a' }], mode: 'queue', channelContext: {} },
      }),
    );
    log.append('fast', draft({ t: 'headline', text: 'h2' }));
    const e2 = log.append(
      'fast',
      draft({
        t: 'input.admitted',
        inputId: 'in2',
        mode: 'queue',
        disposition: 'observe_only',
        input: { inputId: 'in2', origin, content: [{ type: 'text', text: 'b' }], mode: 'queue', channelContext: {} },
      }),
    );
    expect(log.readInputAdmitted('fast', 0).map((e) => e.seq)).toEqual([e1.seq, e2.seq]);
    expect(log.readInputAdmitted('fast', e1.seq).map((e) => e.seq)).toEqual([e2.seq]);
    expect(log.readInputAdmitted('fast', e2.seq)).toEqual([]);

    // Missing disposition (legacy/test event -> fallback scan path)
    const legacy = log.append(
      'legacy',
      draft({
        t: 'input.admitted',
        inputId: 'in_legacy',
        mode: 'queue',
        input: { inputId: 'in_legacy', origin, content: [{ type: 'text', text: 'c' }], mode: 'queue', channelContext: {} },
      }),
    );
    expect(log.readInputAdmitted('legacy', 0).map((e) => e.seq)).toEqual([legacy.seq]);
    log.close();
  });
});
