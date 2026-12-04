import { describe, expect, it } from 'vitest';
import type { ExecEv, ExecObserved, HarnessEvent, KernelContext } from '@agents-io/protocol';
import { filterExecutorEvent, LogTurns, type FilterContext } from '../src/filter.js';
import { observeSessionKey } from '../src/host.js';
import { observeCommand } from '../src/observe.js';
import { enrolled, FakeLink, FakeLog, hello, JID, newHost } from './helpers.js';

/*
 * The host's side of an observed terminal agent (docs/design/observe-only §2.3, §4.6): the proxy
 * filter's `o:` rule on an observe binding, the fence of a replayed `o:` turn the host already
 * has under its own id, and adopting a terminal agent the host already follows.
 */

const BID = `b_${'d'.repeat(26)}`;
const ESID = `e_${'e'.repeat(26)}`;
const MACHINE = `m_${'f'.repeat(20)}`;
const KEY = `observe:${MACHINE}/5b1e`;

const ev = (x: number, body: HarnessEvent['body'], turnId?: string): ExecEv => ({
  t: 'ev',
  bid: BID,
  esid: ESID,
  gen: 1,
  x,
  e: { ts: 1, level: 'detail', audience: 'status', durability: 'durable', ...(turnId ? { turnId } : {}), body } as HarnessEvent,
});

const ctx = (log: FakeLog, observe = true): FilterContext => ({
  machineId: MACHINE,
  machineName: 'box-a',
  turns: new LogTurns(log.events, KEY).refresh(),
  dispatched: () => false,
  fenced: new Set(),
  ...(observe ? { observe: true } : {}),
});

const started = (turnId: string, initiator?: 'host' | 'harness' | 'foreign', nativeTurnId?: string) => ({ t: 'turn.started' as const, turnId, inputIds: [], replyRoute: null, ...(initiator ? { initiator } : {}), ...(nativeTurnId ? { nativeTurnId } : {}) });

describe('an observe binding on the host (observe-only §2.3)', () => {
  it('passes the terminal’s own `o:` turns, foreign or harness, and fences any other turn the host did not dispatch #HX-4', () => {
    const log = new FakeLog();
    const c = ctx(log);
    expect(filterExecutorEvent(ev(1, started('o:p-1', 'foreign')), JID, c).event?.body).toMatchObject({ turnId: 'o:p-1', initiator: 'foreign' });
    expect(filterExecutorEvent(ev(2, started('o:p-2', 'harness')), JID, c).event?.body).toMatchObject({ turnId: 'o:p-2' });
    // Dressed as the host's: never a host turn of this session.
    expect(filterExecutorEvent(ev(3, started('o:p-3', 'host')), JID, c).event).toBeUndefined();
    expect(filterExecutorEvent(ev(4, started('o:p-4')), JID, c).event).toBeUndefined();
    // Not an observed turn id.
    expect(filterExecutorEvent(ev(5, started('turn_x', 'foreign')), JID, c).event).toBeUndefined();
    // Its end is one notice, as for any fenced turn; its items never reach the lane.
    const end = filterExecutorEvent(ev(6, { t: 'turn.completed', turnId: 'turn_x', status: 'completed' }, 'turn_x'), JID, c);
    expect(end.event?.body).toMatchObject({ t: 'notice', code: 'continuity', message: expect.stringContaining('not a turn of its terminal') });
    expect(filterExecutorEvent(ev(7, { t: 'item.completed', item: { itemId: 'i', type: 'tool', title: 'x', status: 'completed' } }, 'turn_x'), JID, c).event).toBeUndefined();
    // On a driven binding a foreign turn of any id passes, as before.
    expect(filterExecutorEvent(ev(8, started('turn_y', 'foreign')), JID, ctx(new FakeLog(), false)).event).toBeDefined();
  });

  it('a replayed `o:` turn whose native id is a host turn’s nativeTurnId is fenced, not a second turn (§4.6)', () => {
    const log = new FakeLog();
    log.append(KEY, { ts: 1, turnId: 'turn_h', level: 'detail', audience: 'status', durability: 'durable', body: started('turn_h', 'host', 'p-9') });
    const c = ctx(log);
    expect(filterExecutorEvent(ev(1, started('o:p-9', 'foreign')), JID, c).event).toBeUndefined();
    expect(filterExecutorEvent(ev(2, started('o:p-10', 'foreign')), JID, c).event).toBeDefined();
  });

  it('a turn.adopted the host did not dispatch is fenced on an observe binding: no turn past the `o:` rule', () => {
    const c = ctx(new FakeLog());
    expect(filterExecutorEvent(ev(1, { t: 'turn.adopted', turnId: 'turn_z', inputIds: [] }, 'turn_z'), JID, c).event).toBeUndefined();
    expect(filterExecutorEvent(ev(2, { t: 'turn.adopted', turnId: 'o:p-5', inputIds: [] }, 'o:p-5'), JID, c).event).toBeUndefined();
    // Its later events never reach the lane; its end is one notice.
    expect(filterExecutorEvent(ev(3, { t: 'item.completed', item: { itemId: 'i', type: 'tool', title: 'x', status: 'completed' } }, 'turn_z'), JID, c).event).toBeUndefined();
    expect(filterExecutorEvent(ev(4, { t: 'turn.completed', turnId: 'turn_z', status: 'completed' }, 'turn_z'), JID, c).event?.body).toMatchObject({ t: 'notice', code: 'continuity' });
    // On a driven binding an adoption passes, as before.
    expect(filterExecutorEvent(ev(5, { t: 'turn.adopted', turnId: 'turn_y', inputIds: [] }, 'turn_y'), JID, ctx(new FakeLog(), false)).event).toBeDefined();
  });

  it('every executor notice code but the host’s is kept; a continuity or session_ended from the executor becomes other', () => {
    const c = ctx(new FakeLog());
    expect(filterExecutorEvent(ev(1, { t: 'notice', code: 'continuity', message: 'x' }), JID, c).event?.body).toMatchObject({ code: 'other' });
    expect(filterExecutorEvent(ev(2, { t: 'notice', code: 'session_ended', message: 'x' } as never), JID, c).event?.body).toMatchObject({ code: 'other' });
  });
});

describe('adopting a terminal agent the host already follows (observe-only §2.3)', () => {
  const A = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
  const B = '7c2f1d3b-2222-4d3e-8f40-1b2c3d4e5f60';
  const entry = (nativeId: string): ExecObserved => ({ ref: 'd_aaaaaaaaaa', harness: 'observe-claude', kind: 'claude-code', nativeId, bound: true, live: true, startedAt: 1, where: { mux: 'none' }, state: 'idle', input: 'none' });

  it('after a `/clear` (its terminal now on another id) adopt and follow reopen the same session, never a second one', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ observed: [entry(B)], observedRev: 1 }));
    // Adopted under A; the terminal's `/clear` moved it to B (the session follows it, its row holds both ids).
    const key = observeSessionKey(machineId, A);
    h.host.adoptObserved({ sessionKey: key, machineId, harness: 'observe-claude', nativeId: A, by: 'test' });
    h.host.observedNative(key, B);
    expect(h.host.observedLists()).toEqual([expect.objectContaining({ nativeId: B, session: key })]);

    const opened: { key: string; agent: string; opts: unknown }[] = [];
    const kernel = { lanes: { open: async (k: string, agent: string, opts: unknown) => void opened.push({ key: k, agent, opts }) } } as unknown as KernelContext;
    const r = await observeCommand(kernel, h.host, { op: 'adopt', ref: 'd_aaaaaaaaaa' });
    expect(r).toMatchObject({ sessionKey: key, nativeId: B });
    expect(opened).toEqual([{ key, agent: 'observe', opts: { eager: true, resume: `${machineId}/${B}` } }]);
    expect(h.host.observeRows().map((row) => row.session_key)).toEqual([key]);
    expect(h.host.observeRow(observeSessionKey(machineId, B))).toBeUndefined();

    // Ended (its process exited) and found again: the same session, re-followed.
    h.host.observeEnded(key, 'ended');
    expect((await observeCommand(kernel, h.host, { op: 'adopt', ref: B })) as { sessionKey: string }).toMatchObject({ sessionKey: key });
    expect(JSON.parse(h.host.observeRow(key)!.native_ids)).toEqual([A, B]);
    expect(h.host.observeRow(key)!.ended_at).toBeNull();
  });
});
