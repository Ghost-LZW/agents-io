import { afterEach, expect, it, vi } from 'vitest';
import type { BodyOf, Resolver } from '@agents-io/protocol';
import { type EventDraft, Hub, Lane, type LaneOptions, SqliteSessionLog } from '../src/index.js';
import { ManualHarness, input, origin, policy, until } from './helpers.js';

const human: Resolver = { kind: 'human', principals: ['fake:alice'], routes: [] };
const sessionKey = 'synthetic';
const observer = 'abcdefgh';
const pane = '01000000-0000-7000-8000-000000000077';
const id = (n: number, base = observer, version = '') => `m:${base}:question:${version}${n.toString(16).padStart(16, '0')}`;
const card = (requestId: string): BodyOf<'request.opened'> => ({
  t: 'request.opened', requestId, title: 'Choose?', kind: 'question', defaultDeny: false, allowAlways: false,
  risk: {}, allowedDecisions: ['answer'], questions: [{ id: 'answer', text: 'Choose?', options: [{ label: 'A' }, { label: 'B' }] }],
});

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });

async function fixture(base = observer, kind = 'codex', overlap = false) {
  const log = new SqliteSessionLog();
  const hub = new Hub(log);
  cleanup.push(async () => log.close());
  const pending = () => hub.snapshot(sessionKey).pendingRequests.map(r => r.requestId);
  const events = () => log.read(sessionKey, 0);
  const withdrawn: string[] = [];
  const observe = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', ...(base === pane ? { origin: 'pane' } : {}) } as const;
  const appointed: Resolver = { kind: 'agent', sessionKey: 'delegate', appointedBy: 'fake:alice',
    appointmentId: 'delegate-1', timeoutMs: 5000, kinds: ['question'], maxRisk: 'medium' };
  const start = (extra: Partial<LaneOptions> = {}) => {
    const harness = Object.assign(new ManualHarness(), {
      adopts: true, dispatch: 'durable' as const, inner: {
        placeOf: () => ({ machine: 'synthetic', kind }),
        screenQuestionMigration: { kind: 'codex', reason: 'superseded_codex_question' },
      },
    });
    const lane = new Lane({ sessionKey, harness, hub, observable: true, policy: policy({ resolve: async b => b.requestId === id(21) || b.requestId === id(22, observer, 'v2:') ? appointed : human }),
      onRequestWaitState: update => { if (update.state === 'withdrawn') hub.afterCommit(() => withdrawn.push(update.requestId)); },
      ...extra,
    });
    const stop = async () => { lane.detach(); await harness.session!.close(); };
    cleanup.push(stop);
    return { lane, harness, stop };
  };
  const append = (turnId: string, body: EventDraft['body'], harness = 'manual') =>
    hub.append(sessionKey, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', harness, turnId, body });
  const first = start();
  await first.lane.command({ type: 'input', sessionKey, mode: 'queue', input: input('go', { id: 'i' }) });
  await until(() => first.harness.session?.starts.length === 1);
  const s = first.harness.session!;
  const turnId = s.starts[0]!.turnId;
  const bound = { t: 'session.bound', nativeId: pane, observe } as const;
  s.push(bound);
  const old = [1, 2, 3, 4].map(n => id(n, base));
  if (overlap) {
    for (let i = 0; i < 3; i++) s.push({ t: 'turn.adopted', turnId, inputIds: ['i'] }, { turnId });
    await until(() => events().filter(e => e.body.t === 'turn.adopted').length === 3);
    // Today's fold protects a running foreground turn. Seed the legacy idle projection
    // so the separate delivery turns can take the foreground without closing A.
    append(turnId, { t: 'session.state', state: 'idle' });
    for (const other of ['B', 'C', 'D', 'E']) {
      const inputIds = [`input-${other}`];
      s.push({ t: 'turn.started', turnId: other, inputIds, replyRoute: null, initiator: 'host' }, { turnId: other });
      s.push({ t: 'input.consumed', turnId: other, inputIds }, { turnId: other });
      s.push({ t: 'notice', code: 'other', message: 'taken into turn o:terminal in the terminal; its answer is there' }, { turnId: other });
      s.complete(other, []);
    }
    await until(() => log.turnStatus!(sessionKey, 'E')?.status === 'completed');
    expect(hub.snapshot(sessionKey)).toMatchObject({ state: 'idle', turn: null });
    for (const key of old) append(turnId, { ...card(key), resolver: human, riskLevel: 'low' });
  } else {
    for (const key of old) s.push(card(key), { turnId });
  }
  await until(() => pending().length === 4);
  await first.stop();
  const next = start();
  await next.lane.open();
  const session = next.harness.session!;
  session.push(bound);
  if (overlap) expect(next.lane.activeTurn()).toBeUndefined();
  else {
    if (base === pane) session.push({ t: 'turn.adopted', turnId, nativeTurnId: 'native', inputIds: ['i'] }, { turnId });
    await until(() => next.lane.activeTurn()?.turnId === turnId);
  }
  return { lane: next.lane, session, append, start, stop: next.stop, pending, events, withdrawn, old, turnId, log, live: id(5, base, 'v2:') };
}

it.each([observer, pane])('rebinds %s with a durable new card before withdrawing four obsolete controls', async base => {
  const { lane, session, pending, events, withdrawn, old, turnId, live } = await fixture(base);
  expect(pending()).toEqual(old);
  session.push(card(live), { turnId, src: 'synthetic:binding:5' });
  await until(() => pending().includes(live));
  expect(pending()).toEqual([live]);
  expect(lane.isRequestAnswerable(live)).toBe(true);
  expect(withdrawn).toEqual(old);
  const audit = events().filter(e => e.body.t.startsWith('request.'));
  expect(audit.slice(0, 5).map(e => e.body)).toMatchObject([...old, live].map(requestId => ({ t: 'request.opened', requestId })));
  expect(audit.slice(5)).toMatchObject(old.map(requestId => ({ turnId, body: {
    t: 'request.resolved', requestId, decision: null, by: 'runtime_cancelled', reason: 'superseded_codex_question',
  } })));
  expect(await lane.resolveRequest(old[0]!, { kind: 'answer', answers: { answer: 'B' } }, origin('fake:alice'))).toMatchObject({ ok: false, reason: 'already_resolved' });
  for (const key of [...old, live, id(6, base, 'v2:')]) session.push(card(key), { turnId });
  await until(() => pending().length === 2);
  expect(pending()).toEqual([live, id(6, base, 'v2:')]);
  expect(session.responses).toEqual([]);
  expect(session.interrupts).toEqual([]);
});

it('preserves unrelated controls, prior answers, and a later legacy open on replay', async () => {
  const { lane, session, pending, events, old, turnId, live } = await fixture();
  session.push({ t: 'request.resolved', requestId: old[0]!, decision: { kind: 'answer', answers: { answer: 'A' } }, by: { kind: 'human', where: 'terminal' } }, { turnId });
  const changed = card(id(10));
  changed.questions![0]!.options!.reverse();
  const other = [
    changed, card(id(21)), card('ordinary'), card(id(11, 'abcdefga')), card(id(12).toUpperCase()),
    { ...card(id(13)), requireHuman: true }, { ...card(id(14)), kind: 'permissions' as const },
    { ...card(id(15)), questions: [{ id: 'menu', text: 'Choose?' }] },
    { ...card(id(16)), questions: [{ ...card(id(16)).questions![0]!, secret: true }] },
  ];
  for (const b of other) session.push(b, { turnId });
  session.push(card(id(17)), { turnId: 'another' });
  session.push(card(id(18)), { turnId, itemId: 'another' });
  session.push(card(id(20)));
  session.push(card(live), { turnId });
  session.push(card(id(19)), { turnId });
  session.push(card(live), { turnId });
  session.push(card('sentinel'), { turnId });
  await until(() => lane.isRequestAnswerable('sentinel'));
  expect(pending()).toEqual([...other.map(b => b.requestId), id(17), id(18), id(20), live, id(19), 'sentinel']);
  expect(events().filter(e => e.body.t === 'request.resolved' && e.body.requestId === old[0])).toMatchObject([{ body: { decision: { answers: { answer: 'A' } } } }]);
  expect(session.responses).toEqual([]);
});

it.each(['open', 'withdrawal'])('keeps every old control through %s rollback and retries a fresh open', async failure => {
  const { log, lane, session, pending, events, withdrawn, old, turnId, live } = await fixture();
  const append = log.append.bind(log);
  const spy = vi.spyOn(log, 'append').mockImplementation((key, draft) => {
    const fail = failure === 'open' ? draft.body.t === 'request.opened' :
      draft.body.t === 'request.resolved' && draft.body.requestId === old[2];
    if (fail) throw new Error('synthetic write failure');
    return append(key, draft);
  });
  session.push(card(live), { turnId });
  await until(() => events().some(e => e.body.t === 'notice' && e.body.message.includes('synthetic write failure')));
  spy.mockRestore();
  expect(pending()).toEqual(old);
  expect(withdrawn).toEqual([]);
  expect(old.every(key => lane.isRequestAnswerable(key))).toBe(true);
  expect(lane.isRequestAnswerable(live)).toBe(false);
  session.push(card(live), { turnId });
  await until(() => pending().includes(live));
  expect(pending()).toEqual([live]);
  expect(withdrawn).toEqual(old);
  expect(session.responses).toEqual([]);
});

it('ignores a non-Codex terminal with matching text and ids', async () => {
  const { session, pending, old, turnId, live } = await fixture(observer, 'claude-code');
  session.push(card(live), { turnId });
  await until(() => pending().includes(live));
  expect(pending()).toEqual([...old, live]);
});

it('requires a fresh human answer path and an explicit live turn', async () => {
  const { session, pending, old, turnId } = await fixture();
  const candidate = (n: number) => card(id(n, observer, 'v2:'));
  session.push(candidate(22), { turnId }); // appointment
  session.push(candidate(23)); // only an inferred turn
  session.push(candidate(24), { turnId: 'stale' });
  session.push({ ...candidate(25), requireHuman: true }, { turnId });
  session.push({ ...candidate(26), questions: [{ id: 'answer', text: 'Choose?', secret: true }] }, { turnId });
  session.push(card('sentinel'), { turnId });
  await until(() => pending().includes('sentinel'));
  expect(pending()).toEqual([...old, ...[22, 23, 24, 25, 26].map(n => candidate(n).requestId), 'sentinel']);
  expect(session.responses).toEqual([]);
});

it('recovers one actionable screen on idle remount after overlapping terminal handoffs', async () => {
  const { lane, session, pending, events, log, append, withdrawn, old, turnId, live, stop, start } = await fixture(pane, 'codex', true);
  const original = events().find(e => e.body.t === 'turn.started')!;
  expect(log.turnStatus!(sessionKey, turnId)).toEqual({ turnId, openedSeq: original.seq, status: null, nativeTurnId: null });
  expect(events().filter(e => e.body.t === 'turn.adopted')).toHaveLength(3);
  log.transaction(() => {
    for (let i = 0; i < 512; i++) {
      append(turnId, { t: 'notice', code: 'other', message: String(i) });
      append(turnId, { t: 'text.snapshot', text: String(i), final: true });
    }
  });
  expect(old.every(key => lane.isRequestAnswerable(key))).toBe(true);
  const reads = vi.spyOn(log, 'read');
  session.push(card(live), { turnId });
  await until(() => pending().includes(live));
  expect(reads.mock.calls.every(([, , limit]) => limit === 1)).toBe(true);
  reads.mockRestore();
  expect(pending()).toEqual([live]);
  expect(withdrawn).toEqual(old);
  expect(lane.activeTurn()).toBeUndefined();
  expect(lane.isRequestAnswerable(live)).toBe(true);
  expect(old.some(key => lane.isRequestAnswerable(key))).toBe(false);
  expect(session.responses).toEqual([]);
  expect(session.interrupts).toEqual([]);
  await stop();
  const recovered = start();
  await recovered.lane.open();
  expect(log.openSessionRequests!(sessionKey)).toMatchObject([{ requestId: live, turnId }]);
  expect([live, ...old].filter(key => recovered.lane.isRequestAnswerable(key))).toEqual([live]);
  expect(recovered.harness.session!.responses).toEqual([]);
  expect(recovered.harness.session!.interrupts).toEqual([]);
});

it.each(['catch up', 'on time'])('arms the persisted owner milestones of a hydrated question only once the executor re-offers it (%s)', async when => {
  const { session, pending, events, turnId, live, stop, start } = await fixture(pane, 'codex', true);
  session.push(card(live), { turnId });
  await until(() => pending().includes(live));
  await stop();
  // Host replaced: stage 1 was sent at +30s; the reminder (stage 2) is due 2h after the wait began.
  const hour = 3_600_000;
  const since = Date.now() - 2 * hour + (when === 'catch up' ? -180_000 : 900);
  const fired: number[] = [];
  const requestScheduler = {
    nextMilestone: (q: { waitingSince: number; reminderStage: number }) => q.reminderStage < 2
      ? { action: 'deliver_steps' as const, at: q.waitingSince + 2 * hour, meta: { nextAction: 'remind' as const, nextActionAt: q.waitingSince + 2 * hour, nextReminderIndex: 2, expiresAt: q.waitingSince + 24 * hour } }
      : { action: 'expire_park' as const, at: q.waitingSince + 24 * hour },
    fireSteps: async (q: { reminderStage: number }) => {
      fired.push(q.reminderStage);
      return { delivered: true, state: 'reminded' as const, reminderStage: 2, remindedAt: [since + 30_000, Date.now()] };
    },
  };
  const recovered = start({
    requestScheduler,
    initialWaitState: ({ requestId }) => requestId === live
      ? { state: 'reminded', waitingSince: since, reminderStage: 1, remindedAt: [since + 30_000], expiresAt: since + 24 * hour } : undefined,
  });
  await recovered.lane.open();
  const reopened = recovered.harness.session!;
  await new Promise(resolve => setTimeout(resolve, 300));
  // The silent restore: answerable, but nothing is scheduled until a live proof comes.
  expect(recovered.lane.isRequestAnswerable(live)).toBe(true);
  expect(recovered.lane.pendingRequest(live)).toMatchObject({ confirmed: false, waitState: 'reminded' });
  expect(fired).toEqual([]);
  const opens = () => events().filter(e => e.body.t === 'request.opened' && e.body.requestId === live);
  for (let i = 0; i < 2; i++) reopened.push(card(live), { turnId });
  await until(() => recovered.lane.pendingRequest(live)?.confirmed === true);
  // Due later: armed for its own time, not fired at confirmation.
  if (when === 'on time') expect(fired).toEqual([]);
  await until(() => fired.length === 1);
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(fired).toEqual([1]);
  expect(recovered.lane.pendingRequest(live)).toMatchObject({ confirmed: true, openedAt: opens()[0]!.ts, waitingSince: since });
  expect(opens()).toHaveLength(1);
  expect(pending()).toEqual([live]);
  expect(await recovered.lane.resolveRequest(live, { kind: 'answer', answers: { answer: 'A' } }, origin('fake:alice'))).toMatchObject({ ok: true });
  expect(await recovered.lane.resolveRequest(live, { kind: 'answer', answers: { answer: 'B' } }, origin('fake:alice'))).toMatchObject({ ok: false });
  reopened.push(card(live), { turnId });
  reopened.push(card('sentinel'), { turnId });
  await until(() => pending().includes('sentinel'));
  expect(pending()).toEqual(['sentinel']);
  expect(opens()).toHaveLength(1);
  expect(fired).toEqual([1]);
  expect(reopened.responses).toHaveLength(1);
  expect(reopened.interrupts).toEqual([]);
});

it.each(['missing', 'closed', 'reused', 'wrong adapter', 'wrong envelope', 'before start', 'adopted'])(
  'checks the exact indexed turn before touching idle controls (%s)', async proof => {
    const { session, pending, append, withdrawn, old, live } = await fixture(pane, 'codex', true);
    const turnId = 'other';
    const start = () => append(proof === 'wrong envelope' ? 'mismatch' : turnId,
      { t: 'turn.adopted', turnId, inputIds: ['x'] }, proof === 'wrong adapter' ? 'different' : 'manual');
    const requestId = id(10, pane);
    const open = () => append(turnId, { ...card(requestId), resolver: human, riskLevel: 'low' });
    if (proof === 'before start') open();
    if (proof !== 'missing') start();
    if (proof === 'closed' || proof === 'reused') {
      append(turnId, { t: 'turn.completed', turnId, status: 'completed' });
      if (proof === 'reused') start();
    }
    if (proof !== 'before start') open();
    session.push(card(live), { turnId });
    await until(() => pending().includes(live));
    expect(pending()).toEqual(proof === 'adopted' ? [...old, live] : [...old, requestId, live]);
    expect(withdrawn).toEqual(proof === 'adopted' ? [requestId] : []);
    expect(session.responses).toEqual([]);
  },
);

it.each(['compacted start', 'compacted opens', 'conflicting snapshot', 'conflicting lane'])(
  'preserves idle controls without unambiguous retained proof (%s)', async conflict => {
    const { session, pending, append, withdrawn, old, live, turnId, log } = await fixture(pane, 'codex', true);
    if (conflict === 'compacted start') log.compact(sessionKey, log.head(sessionKey) - log.turnStatus!(sessionKey, turnId)!.openedSeq);
    if (conflict === 'compacted opens') log.compact(sessionKey);
    const other: BodyOf<'turn.adopted'> = { t: 'turn.adopted', turnId: 'different', inputIds: ['x'] };
    if (conflict === 'conflicting snapshot') append(other.turnId, other);
    if (conflict === 'conflicting lane') {
      session.push(other, { turnId: other.turnId });
      await until(() => !!log.turnStatus!(sessionKey, other.turnId));
      append(other.turnId, { t: 'turn.completed', turnId: other.turnId, status: 'completed' });
    }
    session.push(card(live), { turnId });
    await until(() => pending().includes(live));
    expect(pending()).toEqual([...old, live]);
    expect(withdrawn).toEqual([]);
    expect(session.responses).toEqual([]);
  },
);

it('leaves duplicate, previously answered and foreign-adapter ids alone on the idle path', async () => {
  const { session, pending, append, withdrawn, old, live, turnId } = await fixture(pane, 'codex', true);
  const duplicate = id(11, pane), answered = id(12, pane), foreign = id(13, pane);
  const open = (requestId: string) => ({ ...card(requestId), resolver: human, riskLevel: 'low' as const });
  append('other', open(duplicate));
  append(turnId, open(duplicate));
  append('other', open(answered));
  append('other', { t: 'request.resolved', requestId: answered, by: { kind: 'human', where: 'terminal' },
    decision: { kind: 'answer', answers: { answer: 'B' } } });
  append(turnId, open(answered));
  append(turnId, open(foreign), 'different');
  session.push(card(live), { turnId });
  await until(() => pending().includes(live));
  expect(pending()).toEqual([duplicate, answered, foreign, live]);
  expect(withdrawn).toEqual(old);
  expect(session.responses).toEqual([]);
});

it('a confirmation cannot replace, open or replay a settled screen question #RS-7', async () => {
  const { session, pending, events, turnId, live, stop, start } = await fixture(pane, 'codex', true);
  session.push(card(live), { turnId });
  await until(() => pending().includes(live));
  await stop();
  const recovered = start();
  await recovered.lane.open();
  const s = recovered.harness.session!;
  const push = (body = card(live), turn = turnId) => s.push(body, { turnId: turn, confirmOnly: true });
  push(card(live), 'different');
  push({ ...card(live), title: 'different' });
  push(card('no-binding'));
  s.push({ t: 'notice', code: 'other', message: 'checked guards' });
  await until(() => events().some(e => e.body.t === 'notice' && e.body.message === 'checked guards'));
  expect(pending()).toEqual([live]);
  expect(recovered.lane.pendingRequest(live)).toMatchObject({ confirmed: false, turnId });
  s.push({ t: 'request.resolved', requestId: live, by: 'runtime_cancelled', decision: null }, { turnId });
  await until(() => !pending().includes(live));
  push();
  s.push({ t: 'notice', code: 'other', message: 'checked withdrawal' });
  await until(() => events().some(e => e.body.t === 'notice' && e.body.message === 'checked withdrawal'));
  expect(pending()).toEqual([]);
  expect(events().filter(e => e.body.t === 'request.opened' && e.body.requestId === live)).toHaveLength(1);
  expect(s.responses).toEqual([]);
});

it('a terminal proof arms only the owner wait and cannot trigger a new decision or pass-up #RS-7', async () => {
  const { append, events, stop, start, turnId, live } = await fixture(observer, 'codex', true);
  await stop();
  const appointed = id(22, observer, 'v2:');
  append(turnId, { ...card(appointed), resolver: { kind: 'agent', sessionKey: 'delegate', appointedBy: 'fake:alice',
    appointmentId: 'original', timeoutMs: 5000, kinds: ['question'], maxRisk: 'medium' }, riskLevel: 'low' });
  append(turnId, { ...card(live), resolver: human, riskLevel: 'low' });
  const recovered = start();
  await recovered.lane.open();
  const s = recovered.harness.session!;
  const before = events().filter(e => e.body.t.startsWith('request.'));
  for (const requestId of [appointed, live]) s.push(card(requestId), { turnId, confirmOnly: true });
  await until(() => recovered.lane.pendingRequest(live)?.confirmed === true);
  expect(recovered.lane.pendingRequest(appointed)).toMatchObject({ confirmed: false, appointmentId: 'original' });
  expect(events().filter(e => e.body.t.startsWith('request.'))).toEqual(before);
  expect(s.responses).toEqual([]);
});
