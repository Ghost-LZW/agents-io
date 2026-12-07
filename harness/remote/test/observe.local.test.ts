import { describe, expect, it } from 'vitest';
import type { ExecEv, ExecObserved, HarnessEvent, KernelContext } from '@agents-io/protocol';
import { filterExecutorEvent, LogTurns, type FilterContext } from '../src/filter.js';
import { observeSessionKey } from '../src/host.js';
import { adoptObservedSession, chatAvailabilityOf, observeCommand, renderObserved } from '../src/observe.js';
import { executorsModule, placementMachines } from '../src/feature.js';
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

  it('preserves by { kind: human, where: terminal } on observed request.resolved while stripping spoofed principal fields', () => {
    const obs = ctx(new FakeLog(), true);
    const driven = ctx(new FakeLog(), false);
    const resolvedBody = {
      t: 'request.resolved' as const,
      requestId: 'q:fk:call_1',
      decision: { kind: 'answer' as const, answers: { q0: 'Option A' } },
      by: { kind: 'human' as const, id: 'spoofed-principal', via: 'spoofed-via', where: 'terminal' },
    };
    expect(filterExecutorEvent(ev(1, resolvedBody), JID, obs).event?.body).toMatchObject({
      t: 'request.resolved',
      requestId: 'q:fk:call_1',
      decision: { kind: 'answer', answers: { q0: 'Option A' } },
      by: { kind: 'human', where: 'terminal' },
    });
    expect((filterExecutorEvent(ev(1, resolvedBody), JID, obs).event?.body as { by: Record<string, unknown> }).by).not.toHaveProperty('id');
    expect((filterExecutorEvent(ev(1, resolvedBody), JID, obs).event?.body as { by: Record<string, unknown> }).by).not.toHaveProperty('via');
    // Driven sessions (and non-terminal `by`) still rewrite to `harness`.
    expect(filterExecutorEvent(ev(2, resolvedBody), JID, driven).event?.body).toMatchObject({
      by: { kind: 'harness', id: `executor:${MACHINE}` },
    });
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

  it('adoptObservedSession supports lookup by pane and nativeId, coalesces concurrent adoptions, and reports structured chat availability', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    const boundEntry: ExecObserved = {
      ref: 'd_pane1',
      harness: 'observe-codex',
      kind: 'codex',
      nativeId: A,
      bound: true,
      live: true,
      startedAt: 1,
      where: { mux: 'herdr', server: 'default', pane: 'w1:p2' },
      state: 'idle',
      input: 'none',
    };
    const unboundEntry: ExecObserved = {
      ref: 'd_unb1',
      harness: 'observe-claude',
      kind: 'claude-code',
      bound: false,
      note: 'no transcript file yet',
      live: true,
      startedAt: 2,
      where: { mux: 'herdr', server: 'default', pane: 'w1:p3' },
      state: 'idle',
      input: 'pane',
    };
    link.connect(hello({ observed: [boundEntry, unboundEntry], observedRev: 1 }));

    const list = h.host.observedLists();
    expect(chatAvailabilityOf(list[0]!)).toEqual({ status: 'adoptable' });
    expect(chatAvailabilityOf(list[1]!)).toMatchObject({ status: 'not_readable', reason: 'no_transcript' });

    // Unbound refusal carries structured reason.
    let openCalls = 0;
    let liveLane = false;
    const kernel = {
      lanes: {
        has: () => liveLane,
        open: async () => {
          openCalls++;
          await new Promise((r) => setTimeout(r, 15));
          liveLane = true;
        },
      },
      placement: { of: () => undefined },
      events: () => [],
      head: () => 0,
    } as unknown as KernelContext;

    expect(await adoptObservedSession(kernel, h.host, { ref: 'd_unb1', waitForBound: false })).toMatchObject({ ok: false, code: 'unbound', detail: { reason: 'no_transcript' } });

    // Coalesced concurrent adopt by pane and by nativeId opens the lane only once.
    const [r1, r2] = await Promise.all([
      adoptObservedSession(kernel, h.host, { machine: 'box-a', pane: { id: 'w1:p2' }, waitForBound: false }),
      adoptObservedSession(kernel, h.host, { machine: 'box-a', nativeId: A, waitForBound: false }),
    ]);
    expect(r1).toMatchObject({ ok: true, value: { sessionKey: observeSessionKey(machineId, A), machine: 'box-a', nativeId: A, alreadyAdopted: false } });
    expect(r2).toMatchObject({ ok: true, value: { sessionKey: observeSessionKey(machineId, A), machine: 'box-a', nativeId: A, alreadyAdopted: false } });
    expect(openCalls).toBe(1);

    // Subsequent call sees alreadyAdopted: true and does not reopen.
    const r3 = await adoptObservedSession(kernel, h.host, { ref: 'd_pane1', waitForBound: false });
    expect(r3).toMatchObject({ ok: true, value: { alreadyAdopted: true } });
    expect(openCalls).toBe(1);
    expect(chatAvailabilityOf(h.host.observedLists()[0]!)).toEqual({ status: 'adopted' });
  });

  it('executorsModule config defaults observe.adopt to ask and parses scalar and per-machine maps', () => {
    const resolve = (c: Record<string, unknown>) => executorsModule.config!.resolve(c, { fail: (m: string) => { throw new Error(m); } } as never);
    expect(resolve({}).observeAdopt).toEqual({ default: 'ask', perMachine: {} });
    expect(resolve({ observe: { adopt: 'mux' } }).observeAdopt).toEqual({ default: 'mux', perMachine: {} });
    expect(resolve({ observe: { adopt: { local: 'mux', 'box-a': 'all' } } }).observeAdopt).toEqual({ default: 'ask', perMachine: { local: 'mux', 'box-a': 'all' } });
  });

  it('classifies observe-agy chat availability cleanly: adoptable, adopted, starting, and outside-herdr/no-id not_readable', () => {
    const base = { machine: 'box-a', machineId: MACHINE, machineLive: true, at: 1, harness: 'observe-agy', kind: 'agy', live: true, startedAt: 1, state: 'idle', input: 'none' } as const;
    expect(chatAvailabilityOf({ ...base, ref: 'd_ag1', nativeId: A, bound: true, where: { mux: 'herdr', server: 'default', pane: 'w1:p1' } })).toEqual({ status: 'adoptable' });
    expect(chatAvailabilityOf({ ...base, ref: 'd_ag1', nativeId: A, bound: true, session: observeSessionKey(MACHINE, A), where: { mux: 'herdr', server: 'default', pane: 'w1:p1' } })).toEqual({ status: 'adopted' });
    expect(chatAvailabilityOf({ ...base, ref: 'd_ag2', nativeId: B, bound: false, note: 'starting: no transcript yet', where: { mux: 'herdr', server: 'default', pane: 'w1:p2' } })).toEqual({
      status: 'not_readable',
      reason: 'starting',
      message: 'starting: no transcript yet',
    });
    expect(
      chatAvailabilityOf({
        ...base,
        ref: 'd_ag3',
        bound: false,
        note: 'agy outside herdr has no session id: run agy inside a herdr pane so agents-io can bind its transcript',
        where: { mux: 'none', terminal: 'iTerm2' },
      }),
    ).toMatchObject({ status: 'not_readable', reason: 'no_transcript' });
    expect(
      chatAvailabilityOf({
        ...base,
        ref: 'd_ag4',
        bound: false,
        note: 'herdr did not report a session id for this agy pane: wait for a conversation to start or enable herdr antigravity_cli integration',
        where: { mux: 'herdr', server: 'default', pane: 'w1:p4' },
      }),
    ).toMatchObject({ status: 'not_readable', reason: 'no_transcript' });
  });

  it('surfaces follow/auto-adopt refusals explicitly as not followed in chatAvailability and renderObserved, and cleans up failed fresh adoption rows', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ observed: [entry(A)], observedRev: 1 }));
    let failOpen = true;
    const kernel = {
      lanes: {
        has: () => false,
        open: async () => {
          if (failOpen) throw Object.assign(new Error('too busy, retry later'), { code: 'limit_reached' });
        },
      },
    } as unknown as KernelContext;

    // A fresh adoption whose lanes.open fails must NOT stay marked adopted; recordAdoptError surfaces it.
    const r = await adoptObservedSession(kernel, h.host, { ref: 'd_aaaaaaaaaa', machine: 'box-a', by: 'auto (config)', waitForBound: false });
    expect(r).toEqual({ ok: false, code: 'limit_reached', message: 'box-a: too busy, retry later' });
    if (!r.ok) h.host.recordAdoptError(machineId, A, r.code, r.message);
    expect(h.host.observeRow(observeSessionKey(machineId, A))).toBeUndefined();
    const failedList = h.host.observedLists();
    expect(failedList[0]?.session).toBeUndefined();
    expect(failedList[0]?.adoptError).toEqual({ code: 'limit_reached', message: 'box-a: too busy, retry later' });
    expect(chatAvailabilityOf(failedList[0]!)).toEqual({
      status: 'not_readable',
      reason: 'limit_reached',
      message: 'not followed: box-a: too busy, retry later',
    });
    expect(renderObserved(failedList)).toContain('not followed: box-a: too busy, retry later');

    // Retrying once lanes.open succeeds adopts cleanly and clears the refusal.
    failOpen = false;
    const r2 = await adoptObservedSession(kernel, h.host, { ref: 'd_aaaaaaaaaa', machine: 'box-a', by: 'auto (config)', waitForBound: false });
    expect(r2.ok).toBe(true);
    expect(h.host.observedLists()[0]?.session).toBe(observeSessionKey(machineId, A));
    expect(h.host.observedLists()[0]?.adoptError).toBeUndefined();
    expect(chatAvailabilityOf(h.host.observedLists()[0]!)).toEqual({ status: 'adopted' });
  });

  it('defense-in-depth: filters subagent entries from observed lists, forwards parent runningChildren + OV-8 children, and refuses standalone adoption of a subagent #EX-9', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    const parentId = 'parent-conv-1';
    const childId = 'child-conv-1';
    const parentEntry: ExecObserved = {
      ref: 'd_parent1111',
      harness: 'observe-agy',
      kind: 'agy',
      nativeId: parentId,
      bound: true,
      live: true,
      startedAt: 1_796_000_000_000,
      cwd: '~/demo',
      where: { mux: 'herdr', server: 'default', pane: 'p1' },
      state: 'running',
      input: 'none',
      runningChildren: 1,
      children: [{ id: childId, kind: 'subagent', parent: parentId, state: 'running', role: 'Reviewer', startedAt: 1_796_000_005_000 }],
    };
    const rogueSubagentEntry = {
      ref: 'd_child22222',
      harness: 'observe-agy',
      kind: 'agy',
      nativeId: childId,
      bound: true,
      live: true,
      startedAt: 1_796_000_005_000,
      cwd: '~/demo',
      where: { mux: 'none' },
      state: 'running',
      input: 'none',
      sessionKind: 'subagent',
      parent: parentId,
    } as unknown as ExecObserved;
    link.connect(hello({ observed: [parentEntry, rogueSubagentEntry], observedRev: 1 }));

    // Rogue standalone subagent entry is stripped; parent entry keeps runningChildren + children.
    const listed = h.host.observedLists('box-a');
    expect(listed.map((e) => e.ref)).toEqual(['d_parent1111']);
    const pm = placementMachines(h.host).find((m) => m.name === 'box-a')!;
    expect(pm.observed).toHaveLength(1);
    expect(pm.observed![0]!.runningChildren).toBe(1);
    expect(pm.observed![0]!.children).toEqual([
      { id: childId, kind: 'subagent', parent: parentId, state: 'running', role: 'Reviewer', startedAt: 1_796_000_005_000 },
    ]);

    // Explicitly adopting the subagent by nativeId or ref is refused.
    let opened = 0;
    const kernel = {
      lanes: {
        has: () => false,
        open: async () => {
          opened++;
        },
      },
      head: () => 0,
      events: () => [],
      stopping: () => false,
    } as unknown as KernelContext;
    const r = await adoptObservedSession(kernel, h.host, { machine: 'box-a', nativeId: childId, waitForBound: false });
    expect(r).toEqual({
      ok: false,
      code: 'refused',
      message: `${childId} is a subagent of ${parentId}, not a standalone terminal agent`,
      detail: { reason: 'subagent', parent: parentId },
    });
    expect(opened).toBe(0);
  });
});
