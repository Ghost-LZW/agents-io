import { describe, expect, it } from 'vitest';
import type { ExecCmd, ExecObserved, HarnessEvent, KernelContext } from '@agents-io/protocol';
import { RemoteError } from '../src/host.js';
import { placedAdapter } from '../src/feature.js';
import { adoptObservedSession, chatAvailabilityOf } from '../src/observe.js';
import type { RemoteHarness } from '../src/session.js';
import { enrolled, FakeLink, hello, JID, newHost } from './helpers.js';
import { adoptedSessionKey } from '../src/ids.js';

/*
 * End-to-end host + observe-session lifecycle on terminal clear / conversation switch
 * (from-coordinator-clear.md):
 *   Case A: cleared and new conversation proved -> old session ends (history kept, notice names
 *           new session key), pane drops old session and becomes adoptable under new session key,
 *           and input to old session is refused `observe_gone` with actionable words.
 *   Case B: cleared and new conversation NOT proved yet (e.g. 2 conversations in cwd) -> old
 *           session ends (history kept, notice says new conversation not proved yet), pane shows as
 *           terminal without a chat (`not_readable`), and input to old session is refused `observe_gone`.
 */

const ESID = `e_${'c'.repeat(26)}`;

function mkObserved(opts: { ref?: string; nativeId?: string; bound: boolean; note?: string; input?: 'pane' | 'none' }): ExecObserved {
  return {
    ref: opts.ref ?? 'd_codex11111',
    harness: 'observe-codex',
    kind: 'codex',
    ...(opts.nativeId !== undefined ? { nativeId: opts.nativeId } : {}),
    bound: opts.bound,
    live: true,
    startedAt: 1_796_000_000_000,
    cwd: '~/repo',
    where: { mux: 'herdr', server: 'default', pane: 'w1:p1' },
    state: 'idle',
    input: opts.input ?? 'pane',
    ...(opts.note !== undefined ? { note: opts.note } : {}),
  };
}

function makeKernel(h: ReturnType<typeof newHost>, adapterRef: { current: RemoteHarness | undefined }) {
  const liveLanes = new Set<string>();
  const kernel = {
    db: h.db,
    events: (k: string, from: number) => h.log.events(k, from),
    head: (k: string) => h.log.all(k).at(-1)?.seq ?? 0,
    log: () => undefined,
    stopping: () => false,
    placement: { of: () => undefined },
    lanes: {
      has: (k: string) => liveLanes.has(k),
      open: async (sessionKey: string, _agent: string, opts?: { resume?: string }) => {
        const s = await adapterRef.current!.open({
          sessionKey,
          generation: 1,
          cwd: '/',
          run: { harness: '@box-a/observe-codex', model: '', profile: 'default' },
          ...(opts?.resume ? { resume: opts.resume } : {}),
        });
        liveLanes.add(sessionKey);
        const drained = (async () => {
          for await (const ev of s.events) h.log.append(sessionKey, ev);
          liveLanes.delete(sessionKey);
        })();
        return { session: s, drained };
      },
    },
  } as unknown as KernelContext & { lanes: { open: (k: string, a: string, o?: { resume?: string }) => Promise<{ session: unknown; drained: Promise<void> }> } };
  return { kernel, liveLanes };
}

function answerOpen(link: FakeLink, nativeId: string): ExecCmd {
  const openCmd = link.frames('cmd').find((c) => c.op === 'open');
  if (!openCmd) throw new Error('expected open command');
  return openCmd;
}

describe('observed session lifecycle on clear / conversation switch (host side)', () => {
  it('Case A (proved new conversation): ends old session naming new session key, leaves pane adoptable under new id, and refuses input to old session', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    const oldId = '01000000-0000-7000-8000-000000000001';
    const newId = '01000000-0000-7000-8000-000000000002';
    const oldKey = adoptedSessionKey(undefined, machineId, oldId);
    const newKey = adoptedSessionKey(undefined, machineId, newId);

    link.connect(hello({ observed: [mkObserved({ nativeId: oldId, bound: true })], observedRev: 1 }));

    const adapterRef: { current: RemoteHarness | undefined } = { current: undefined };
    const { kernel, liveLanes } = makeKernel(h, adapterRef);
    const adapter = placedAdapter(kernel, 'box-a', 'observe-codex', () => undefined);
    adapterRef.current = adapter;

    // Adopt old conversation and answer executor `open`.
    const adoptP = adoptObservedSession(kernel, h.host, { ref: 'd_codex11111', machine: 'box-a', waitForBound: false });
    await new Promise((r) => setTimeout(r, 15));
    const openCmd = answerOpen(link, oldId);
    h.host.answer(link, { t: 'res', cid: openCmd.cid, ok: true, value: { mode: 'opened', esid: ESID, nativeId: oldId } });
    const adopted = await adoptP;
    expect(adopted).toMatchObject({ ok: true, value: { sessionKey: oldKey, nativeId: oldId } });

    // Drain initial history event before clear.
    h.host.event(link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: ESID,
      gen: 1,
      x: 1,
      e: { ts: 100, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: oldId } } as HarnessEvent,
    });
    h.host.event(link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: ESID,
      gen: 1,
      x: 2,
      e: { ts: 101, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 'o:t1', inputIds: [], replyRoute: null, initiator: 'foreign' } } as HarnessEvent,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(liveLanes.has(oldKey)).toBe(true);

    // Terminal clears and proves `newId`: executor sends updated observed list + closing `ev.closed` notice.
    h.host.observed(link, { t: 'observed', rev: 2, list: [mkObserved({ nativeId: newId, bound: true })] });
    h.host.event(link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: ESID,
      gen: 1,
      x: 3,
      e: {
        ts: 200,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'notice', code: 'other', message: `switched to conversation ${newId}: this session ended and its history is kept` },
      } as HarnessEvent,
      closed: { reason: `switched to conversation ${newId}` },
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(liveLanes.has(oldKey)).toBe(false);

    // Old session row is marked ended, its history is kept, and its session_ended notice says the terminal moved on
    // (it names the session of the new conversation once one follows it; none does yet here).
    expect(h.host.observeRow(oldKey)?.ended_at).not.toBeNull();
    const oldLog = h.log.all(oldKey);
    expect(oldLog.some((e) => e.body.t === 'turn.started' && e.body.turnId === 'o:t1')).toBe(true);
    const endedNotice = oldLog.find((e) => e.body.t === 'notice' && e.body.code === 'session_ended');
    expect(endedNotice?.body).toMatchObject({
      t: 'notice',
      code: 'session_ended',
      message: "the terminal on box-a started a new conversation; this session ended and its history is kept. The pane's new conversation is followed as a session of its own",
    });
    // No duplicate raw `other` close notice in the log.
    expect(oldLog.filter((e) => e.body.t === 'notice' && e.body.code === 'other')).toEqual([]);

    // Pane no longer maps to oldKey and is adoptable under newId.
    const views = h.host.observedLists('box-a');
    expect(views).toHaveLength(1);
    expect(views[0]!.session).toBeUndefined();
    expect(views[0]!.nativeId).toBe(newId);
    expect(chatAvailabilityOf(views[0]!)).toEqual({ status: 'adoptable' });

    // Input / reopen to the old ended session is refused with `observe_gone` and actionable words.
    await expect(
      adapter.open({
        sessionKey: oldKey,
        generation: 2,
        cwd: '/',
        run: { harness: '@box-a/observe-codex', model: '', profile: 'default' },
        resume: `${machineId}/${oldId}`,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof RemoteError && err.code === 'observe_gone' && err.message.includes('nothing was typed'));

    // Adopting the new conversation opens its own fresh session under `newKey`.
    const adoptNewP = adoptObservedSession(kernel, h.host, { ref: 'd_codex11111', machine: 'box-a', waitForBound: false });
    await new Promise((r) => setTimeout(r, 15));
    const openNewCmd = link.frames('cmd').filter((c) => c.op === 'open').at(-1)!;
    h.host.answer(link, { t: 'res', cid: openNewCmd.cid, ok: true, value: { mode: 'opened', esid: ESID, nativeId: newId } });
    expect(await adoptNewP).toMatchObject({ ok: true, value: { sessionKey: newKey, nativeId: newId } });
  });

  it('Case B & C (unproved after clear, and forgotten): ends old session, shows pane as terminal without a chat, and refuses input to old session with observe_gone', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    const oldId = '01000000-0000-7000-8000-000000000011';
    const oldKey = adoptedSessionKey(undefined, machineId, oldId);

    link.connect(hello({ observed: [mkObserved({ nativeId: oldId, bound: true })], observedRev: 1 }));

    const adapterRef: { current: RemoteHarness | undefined } = { current: undefined };
    const { kernel, liveLanes } = makeKernel(h, adapterRef);
    const adapter = placedAdapter(kernel, 'box-a', 'observe-codex', () => undefined);
    adapterRef.current = adapter;

    const adoptP = adoptObservedSession(kernel, h.host, { ref: 'd_codex11111', machine: 'box-a', waitForBound: false });
    await new Promise((r) => setTimeout(r, 15));
    const openCmd = answerOpen(link, oldId);
    h.host.answer(link, { t: 'res', cid: openCmd.cid, ok: true, value: { mode: 'opened', esid: ESID, nativeId: oldId } });
    await adoptP;

    h.host.event(link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: ESID,
      gen: 1,
      x: 1,
      e: { ts: 100, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: oldId } } as HarnessEvent,
    });
    await new Promise((r) => setTimeout(r, 20));

    // Terminal cleared into an unproved state (e.g., 2 conversations in ~/repo).
    const note = "2 conversations in ~/repo could be its: can't tell them apart";
    h.host.observed(link, { t: 'observed', rev: 2, list: [mkObserved({ bound: false, note })] });
    h.host.event(link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: ESID,
      gen: 1,
      x: 2,
      e: {
        ts: 200,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'notice', code: 'other', message: `left conversation without proving a new one (${note}): this session ended and its history is kept` },
      } as HarnessEvent,
      closed: { reason: 'unbound' },
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(liveLanes.has(oldKey)).toBe(false);
    expect(h.host.observeRow(oldKey)?.ended_at).not.toBeNull();

    const oldLog = h.log.all(oldKey);
    expect(oldLog.some((e) => e.body.t === 'session.bound')).toBe(true);
    expect(oldLog.find((e) => e.body.t === 'notice' && e.body.code === 'session_ended')?.body).toMatchObject({
      code: 'session_ended',
      message: expect.stringContaining('new conversation is not proved yet'),
    });
    expect(oldLog.filter((e) => e.body.t === 'notice' && e.body.code === 'other')).toEqual([]);

    // Pane is shown as a terminal without a chat (`not_readable`), with no `session`.
    const views = h.host.observedLists('box-a');
    expect(views).toHaveLength(1);
    expect(views[0]!.session).toBeUndefined();
    expect(views[0]!.bound).toBe(false);
    expect(chatAvailabilityOf(views[0]!)).toEqual({ status: 'not_readable', reason: 'ambiguous', message: note });

    // Input to old ended session is refused with `observe_gone`.
    await expect(
      adapter.open({
        sessionKey: oldKey,
        generation: 2,
        cwd: '/',
        run: { harness: '@box-a/observe-codex', model: '', profile: 'default' },
        resume: `${machineId}/${oldId}`,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof RemoteError && err.code === 'observe_gone' && err.message.includes('nothing was typed'));

    // Forgotten session is also refused with `observe_gone`.
    h.host.observeEnded(oldKey, 'forgotten');
    await expect(
      adapter.open({
        sessionKey: oldKey,
        generation: 3,
        cwd: '/',
        run: { harness: '@box-a/observe-codex', model: '', profile: 'default' },
        resume: `${machineId}/${oldId}`,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof RemoteError && err.code === 'observe_gone' && err.message.includes('forgotten'));
  });

  it('validates newNativeId, anchors unbound notice suffix, sanitizes note (P1-6), and enqueues close on legacy in-place switch (P2-4)', async () => {
    // 1. Switched with invalid newNativeId -> omits session key from session_ended notice.
    const h1 = newHost();
    const { machineId: m1 } = await enrolled(h1.host, 'box-s1');
    const link1 = new FakeLink(h1.host, m1);
    const id1 = '01000000-0000-7000-8000-000000000021';
    const key1 = adoptedSessionKey(undefined, m1, id1);
    link1.connect(hello({ observed: [mkObserved({ nativeId: id1, bound: true })], observedRev: 1 }));
    const adapterRef1: { current: RemoteHarness | undefined } = { current: undefined };
    const k1 = makeKernel(h1, adapterRef1);
    const adapter1 = placedAdapter(k1.kernel, 'box-s1', 'observe-codex', () => undefined);
    adapterRef1.current = adapter1;
    const p1 = adoptObservedSession(k1.kernel, h1.host, { ref: 'd_codex11111', machine: 'box-s1', waitForBound: false });
    await new Promise((r) => setTimeout(r, 15));
    const cmd1 = answerOpen(link1, id1);
    h1.host.answer(link1, { t: 'res', cid: cmd1.cid, ok: true, value: { mode: 'opened', esid: ESID, nativeId: id1 } });
    await p1;
    h1.host.event(link1, {
      t: 'ev',
      bid: cmd1.bid,
      esid: ESID,
      gen: 1,
      x: 1,
      e: { ts: 100, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'switched to conversation ../bad id: this session ended and its history is kept' } } as HarnessEvent,
      closed: { reason: 'switched' },
    });
    await new Promise((r) => setTimeout(r, 30));
    const ended1 = h1.log.all(key1).find((e) => e.body.t === 'notice' && e.body.code === 'session_ended');
    expect((ended1?.body as { message: string }).message).toBe('the terminal on box-s1 started a new conversation; this session ended and its history is kept');

    // 2. Unbound with `):`, newlines, bidi/control chars, and >512 chars in note -> anchored and sanitized.
    const h2 = newHost();
    const { machineId: m2 } = await enrolled(h2.host, 'box-s2');
    const link2 = new FakeLink(h2.host, m2);
    const id2 = '01000000-0000-7000-8000-000000000022';
    const key2 = adoptedSessionKey(undefined, m2, id2);
    link2.connect(hello({ observed: [mkObserved({ nativeId: id2, bound: true })], observedRev: 1 }));
    const adapterRef2: { current: RemoteHarness | undefined } = { current: undefined };
    const k2 = makeKernel(h2, adapterRef2);
    const adapter2 = placedAdapter(k2.kernel, 'box-s2', 'observe-codex', () => undefined);
    adapterRef2.current = adapter2;
    const p2 = adoptObservedSession(k2.kernel, h2.host, { ref: 'd_codex11111', machine: 'box-s2', waitForBound: false });
    await new Promise((r) => setTimeout(r, 15));
    const cmd2 = answerOpen(link2, id2);
    h2.host.answer(link2, { t: 'res', cid: cmd2.cid, ok: true, value: { mode: 'opened', esid: ESID, nativeId: id2 } });
    await p2;
    const rawNote = `prefix): middle\nline2\u0007\u202e${'x'.repeat(600)}`;
    h2.host.event(link2, {
      t: 'ev',
      bid: cmd2.bid,
      esid: ESID,
      gen: 1,
      x: 1,
      e: {
        ts: 100,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'notice', code: 'other', message: `left conversation without proving a new one (${rawNote}): this session ended and its history is kept` },
      } as HarnessEvent,
      closed: { reason: 'unbound' },
    });
    await new Promise((r) => setTimeout(r, 30));
    const msg2 = (h2.log.all(key2).find((e) => e.body.t === 'notice' && e.body.code === 'session_ended')?.body as { message: string }).message;
    expect(msg2).toContain('prefix): middle line2');
    expect(msg2).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f]/);
    const extracted = /\((.+)\); this session ended/.exec(msg2)?.[1] ?? '';
    expect(extracted.length).toBe(512);

    // 3. Legacy executor in-place switch (session.bound with new nativeId, no ev.closed): yields session_ended, enqueues close, and omits invalid nativeId.
    const h3 = newHost();
    const { machineId: m3 } = await enrolled(h3.host, 'box-s3');
    const link3 = new FakeLink(h3.host, m3);
    const id3 = '01000000-0000-7000-8000-000000000023';
    const key3 = adoptedSessionKey(undefined, m3, id3);
    link3.connect(hello({ observed: [mkObserved({ nativeId: id3, bound: true })], observedRev: 1 }));
    const adapterRef3: { current: RemoteHarness | undefined } = { current: undefined };
    const k3 = makeKernel(h3, adapterRef3);
    const adapter3 = placedAdapter(k3.kernel, 'box-s3', 'observe-codex', () => undefined);
    adapterRef3.current = adapter3;
    const p3 = adoptObservedSession(k3.kernel, h3.host, { ref: 'd_codex11111', machine: 'box-s3', waitForBound: false });
    await new Promise((r) => setTimeout(r, 15));
    const cmd3 = answerOpen(link3, id3);
    h3.host.answer(link3, { t: 'res', cid: cmd3.cid, ok: true, value: { mode: 'opened', esid: ESID, nativeId: id3 } });
    await p3;
    h3.host.event(link3, {
      t: 'ev',
      bid: cmd3.bid,
      esid: ESID,
      gen: 1,
      x: 1,
      e: { ts: 100, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: id3 } } as HarnessEvent,
    });
    h3.host.event(link3, {
      t: 'ev',
      bid: cmd3.bid,
      esid: ESID,
      gen: 1,
      x: 2,
      e: { ts: 200, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'bad id/with/slash' } } as HarnessEvent,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(k3.liveLanes.has(key3)).toBe(false);
    const ended3 = h3.log.all(key3).find((e) => e.body.t === 'notice' && e.body.code === 'session_ended');
    expect((ended3?.body as { message: string }).message).toBe('the terminal on box-s3 started a new conversation; this session ended and its history is kept');
    expect(link3.frames('cmd').some((c) => c.op === 'close' && c.bid === cmd3.bid)).toBe(true);
  });
});
