import { describe, expect, it } from 'vitest';
import type { SessionRetireAnswer } from '@agents-io/protocol';
import { LocalClient } from '@agents-io/kernel';
import { cleanups, daemon, tmp, type World } from './helpers.js';

async function eventually(check: () => Promise<boolean>, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function connectSession(w: World, sessionKey: string): Promise<LocalClient> {
  const { token } = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey, agent: 'default', machineId: null, bid: null });
  const client = await LocalClient.connect(w.config.socketPath, { token });
  cleanups.push(() => client.close());
  return client;
}

const inboxRules = {
  rules: [{ id: 'owner-letters', on: ['letter'], steps: [{ after: '0s', target: { kind: 'inbox' }, standing: 'observe' }] }],
};

async function archived(owner: LocalClient): Promise<string[]> {
  return (await owner.sessions({ archived: 'only' })).map((s) => s.sessionKey);
}

describe('aio retire: a session retires only when its work is done or handed off (decision 2026-12-11)', () => {
  it('manual owner sessions stay open before any letter, transfer, park or deferred close, even with a waiter', async () => {
    const w = await daemon({ raw: { ...inboxRules, sessionRetention: { manualOwnerSessions: true } } });
    const owner = await w.client();
    for (const sessionKey of ['s:chat', 's:listener']) await owner.createSession({ sessionKey });
    const chat = await connectSession(w, 's:chat');
    const listener = await connectSession(w, 's:listener');
    const before = await owner.noticesRead({});
    const manual = { code: 'forbidden', detail: { reason: 'manual_owner_session' } };
    await expect(chat.retire({ line: 'complete', handoff: 'repo:done.md@abcdef', handoffState: { state: 'closed' } })).rejects.toMatchObject(manual);
    await expect(chat.retire({ line: 'pending', handoff: 'repo:open.md', handoffState: { state: 'open' } })).rejects.toMatchObject(manual);
    await expect(chat.retire({ line: 'wait', park: 'later', waitsOn: 'event' })).rejects.toMatchObject(manual);
    const wait = await listener.waitAdd({ child: { sessionKey: 's:chat' }, waiter: { session: 's:listener' }, events: ['finished'], until: 'end' });
    await expect(chat.retire({ line: 'complete', to: 's:listener', done: true })).rejects.toMatchObject(manual);
    await listener.waitRemove(wait.id);
    expect((await owner.noticesRead({})).notices).toEqual(before.notices);
    expect(w.gw.listen.manager.pendingCount('s:listener')).toBe(0);
    expect((await listed(owner, 's:chat'))?.parked).toBeUndefined();
    expect(await archived(owner)).toEqual([]);
    await owner.createSession({ sessionKey: 's:worker' });
    w.gw.dispatches.record({ kind: 'session', by: { sessionKey: 's:listener' }, target: { sessionKey: 's:worker' }, waiter: { session: 's:listener' } });
    const worker = await connectSession(w, 's:worker');
    expect((await worker.retire({ line: 'worker complete', done: true, to: 'owner' })).state).toBe('retired');
    expect((await owner.retire({ sessionKey: 's:chat', line: 'close by key', done: true })).state).toBe('retired');
    expect((await archived(owner)).sort()).toEqual(['s:chat', 's:worker']);
  });

  it('hands off to the upstream owner as an inbox letter, then archives; refuses what it must and says why #PL-13', async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    expect(await owner.features()).toContain('session.retire');
    await owner.createSession({ sessionKey: 's:alpha' });
    await owner.createSession({ sessionKey: 's:beta' });
    const alpha = await connectSession(w, 's:alpha');

    // A session retires only itself.
    await expect(alpha.retire({ sessionKey: 's:beta', line: 'done' })).rejects.toMatchObject({ code: 'forbidden' });
    // The line is one line of at most 200 characters.
    await expect(alpha.retire({ line: 'x'.repeat(201) })).rejects.toMatchObject({ code: 'bad_request' });
    // Not while it still waits on a session it gave work to.
    const wait = await alpha.waitAdd({ child: { sessionKey: 's:beta' }, waiter: { session: 's:alpha' }, events: ['finished'], until: 'end' });
    await expect(alpha.retire({ line: 'done' })).rejects.toMatchObject({ code: 'children_running', detail: { children: ['s:beta'] } });
    await alpha.waitRemove(wait.id);

    const r: SessionRetireAnswer = await alpha.retire({ line: 'README now uses pnpm; nothing left', handoff: 'handoffs:docs.md@e594b28', done: true, handoffState: { state: 'closed', status: 'closed' } });
    expect(r).toMatchObject({ sessionKey: 's:alpha', state: 'retired', handoff: { to: 'owner', basis: 'upstream', delivery: 'inbox', pointer: 'handoffs:docs.md@e594b28' } });
    expect(r.archivedAt).toBeTypeOf('number');
    expect(await archived(owner)).toEqual(['s:alpha']);
    const notices = (await owner.noticesRead({})).notices;
    expect(
      notices.some((n) => n.wait === null && n.block.event === 'notice' && n.block.code === 'tell' && n.block.text === 'Retired: README now uses pnpm; nothing left (handoff: handoffs:docs.md@e594b28)'),
    ).toBe(true);
  });

  it('with no upstream asks for a handoff pointer; with one, the pointer goes to the owner #PL-13', async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:solo' });
    const solo = await connectSession(w, 's:solo');
    (w.gw as unknown as { resolveSessionUpstream: () => unknown }).resolveSessionUpstream = () => ({ kind: 'none', reason: 'no_upstream' });

    await expect(solo.retire({ line: 'round done' })).rejects.toMatchObject({ code: 'handoff_required' });
    expect(await archived(owner)).toEqual([]);
    const r = await solo.retire({ line: 'round done', handoff: 'handoffs/solo.md', done: true });
    expect(r).toMatchObject({ state: 'retired', handoff: { to: 'owner', basis: 'no_upstream', delivery: 'inbox' } });
    expect(await archived(owner)).toEqual(['s:solo']);
  });

  it('a session given the handoff must take it; then the retiring session is archived #PL-13', async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:worker' });
    await owner.createSession({ sessionKey: 's:lead' });
    const worker = await connectSession(w, 's:worker');
    const lead = await connectSession(w, 's:lead');
    await lead.listenAdd({ kinds: ['tell'], channel: { via: 'queue' } });

    const r = await worker.retire({ line: 'tests green; release notes left', to: 's:lead', handoff: 'handoffs/release.md' });
    expect(r).toMatchObject({ state: 'handing_off', handoff: { to: 's:lead', basis: 'to', delivery: 'queued' }, timeoutMs: 120_000 });
    // Asking again while handing off is refused, not done twice.
    await expect(worker.retire({ line: 'again', to: 's:lead' })).rejects.toMatchObject({ code: 'already_retiring' });
    expect(await archived(owner)).toEqual([]);

    const got = await lead.listenNext({});
    expect(got.items.map((i) => [i.from, i.summary, i.body])).toEqual([['s:worker', 'tests green; release notes left', 'handoff: handoffs/release.md']]);
    await eventually(async () => (await archived(owner)).includes('s:worker'), 5_000);
  });

  it('a handoff not taken in time goes to the owner, and the session stays open #PL-13', async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:worker' });
    await owner.createSession({ sessionKey: 's:busy' });
    // It keeps what is sent to it for a pull it does not make (RF-24: else it is woken with the handoff and takes it).
    await owner.listenHold({ target: 's:busy', hold: true });
    const worker = await connectSession(w, 's:worker');

    const r = await worker.retire({ line: 'half done; parser left', to: 's:busy', timeoutMs: 5_000 });
    expect(r).toMatchObject({ state: 'handing_off', handoff: { to: 's:busy', delivery: 'queued' }, timeoutMs: 5_000 });
    await eventually(async () => (await owner.noticesRead({})).notices.some((n) => n.block.event === 'notice' && n.block.text.includes('was not taken')), 10_000);
    const n = (await owner.noticesRead({})).notices.find((x) => x.block.event === 'notice' && x.block.text.includes('was not taken'))!;
    expect(n.block.event === 'notice' && n.block.text).toBe('Handoff from s:worker to s:busy was not taken in 5 s; s:worker stays open. half done; parser left');
    expect(await archived(owner)).toEqual([]);
    // The handoff was taken back: the other session is not handed it later as well.
    expect(w.gw.listen.manager.pendingCount('s:busy')).toBe(0);
  }, 20_000);

  it('the owner retires a session by key: nothing to hand to the owner; an unknown session is refused #PL-13', async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:old' });
    const r = await owner.retire({ sessionKey: 's:old', line: 'superseded' });
    expect(r).toMatchObject({ state: 'retired', handoff: { to: 'owner', delivery: 'none' } });
    expect(await archived(owner)).toEqual(['s:old']);
    await expect(owner.retire({ sessionKey: 's:old', line: 'again' })).rejects.toMatchObject({ code: 'archived' });
    await expect(owner.retire({ sessionKey: 's:nope', line: 'x' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(owner.retire({ line: 'x' })).rejects.toMatchObject({ code: 'bad_request' });
  });
});

async function listed(owner: LocalClient, key: string) {
  return (await owner.sessions({ archived: 'include' })).find((s) => s.sessionKey === key);
}

describe('aio retire: work that still waits parks the session instead of putting it away (owner, 2026-12-12) #PL-14', () => {
  it('an open handoff handed to the owner parks: listed with its line and what it waits for, a letter in the inbox, not archived #PL-14', async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:pets' });
    const pets = await connectSession(w, 's:pets');

    const r = await pets.retire({
      line: 'feeder picked; install materials and device sign-in left',
      handoff: 'handoffs:pets.md@abc1234',
      handoffState: { state: 'open', status: 'open', waiting: ['buy the feeder and sign in on the device'] },
    });
    expect(r).toMatchObject({
      sessionKey: 's:pets',
      state: 'parked',
      handoff: { to: 'owner', delivery: 'inbox' },
      parked: { waitsOn: 'owner', what: 'buy the feeder and sign in on the device', handoff: 'handoffs:pets.md@abc1234', because: 'handoff_open' },
    });
    expect(r.archivedAt).toBeUndefined();
    expect(await archived(owner)).toEqual([]);
    const s = await listed(owner, 's:pets');
    expect(s?.parked).toMatchObject({ line: 'feeder picked; install materials and device sign-in left', waitsOn: 'owner', because: 'handoff_open' });
    const notices = (await owner.noticesRead({})).notices;
    const letter = notices.find((n) => n.block.event === 'notice' && n.block.text.startsWith('Parked, waits on you:'));
    expect(letter?.block.event === 'notice' && letter.block.text).toBe(
      'Parked, waits on you: feeder picked; install materials and device sign-in left — waiting for: buy the feeder and sign in on the device (handoff: handoffs:pets.md@abc1234). Reply to resume it; mark it done when nothing is left.',
    );
    expect(r.parked?.letterId).toBeTypeOf('string');
    // `--done` does not override an open handoff: nobody took the work over.
    await owner.createSession({ sessionKey: 's:pets2' });
    const pets2 = await connectSession(w, 's:pets2');
    const r2 = await pets2.retire({ line: 'left for later', done: true, handoff: 'handoffs:pets.md', handoffState: { state: 'open', left: ['wire the feeder'] } });
    expect(r2).toMatchObject({ state: 'parked', parked: { because: 'handoff_open', what: 'wire the feeder' } });
  });

  it("the owner's reply resumes a parked session; the owner marks one done in one call #PL-14", async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:a' });
    await owner.createSession({ sessionKey: 's:b' });
    const a = await connectSession(w, 's:a');
    const b = await connectSession(w, 's:b');
    expect(await a.retire({ line: 'waits on the purchase', park: 'the owner buys the feeder' })).toMatchObject({ state: 'parked', parked: { because: 'asked', waitsOn: 'owner' } });
    expect(await b.retire({ line: 'waits on the owner', park: 'a yes or no' })).toMatchObject({ state: 'parked' });

    // The reply: its input ends the parking (the conversation goes on in the same session).
    await owner.input('s:a', 'bought it, go on');
    await eventually(async () => (await listed(owner, 's:a'))?.parked === undefined, 5_000);
    expect(w.gw.records.flag('parked:s:a')).toBeUndefined();

    // Done: archived, no longer parked.
    const done = await owner.retire({ sessionKey: 's:b', line: 'not needed after all', done: true });
    expect(done).toMatchObject({ state: 'retired', handoff: { delivery: 'none' } });
    const sb = await listed(owner, 's:b');
    expect(sb?.archivedAt).toBeTypeOf('number');
    expect(sb?.parked).toBeUndefined();
    expect(w.gw.records.flag('parked:s:b')).toBeUndefined();
  });

  it('persists parking across restart and reopens the original native conversation on reply #PL-14', async () => {
    const dir = tmp();
    const key = 's:waiting';
    const w = await daemon({
      dir,
      raw: inboxRules,
      script: async (t) => {
        t.emit({ t: 'session.bound', nativeId: 'native-before-parking' });
      },
    });
    const owner = await w.client();
    await owner.createSession({ sessionKey: key });
    await owner.input(key, 'prepare release');
    await eventually(async () => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'), 5000);
    const bound = w.gw.hub.log.read(key, 0).find((e) => e.body.t === 'session.bound')?.body;
    if (bound?.t !== 'session.bound') throw new Error('missing native binding');
    await owner.retire({ sessionKey: key, line: 'prepared', park: 'approval' });
    await w.stop();

    const next = await daemon({ dir, raw: inboxRules });
    const user = await next.client();
    expect((await listed(user, key))?.parked?.what).toBe('approval');
    await user.input(key, 'approved');
    await eventually(async () => next.harness.sessions.length > 0, 5000);
    expect(next.harness.sessions[0]!.args.resume).toBe(bound.nativeId);
    expect((await listed(user, key))?.parked).toBeUndefined();
  });

  it('a session waiting on an event parks without a letter, and an urgent event resumes it #PL-14', async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:watcher' });
    await owner.createSession({ sessionKey: 's:other' });
    const watcher = await connectSession(w, 's:watcher');
    const other = await connectSession(w, 's:other');
    const r = await watcher.retire({ line: 'waits for the build', park: 'the build finishes and s:other tells me', waitsOn: 'event' });
    expect(r).toMatchObject({ state: 'parked', handoff: { delivery: 'none' }, parked: { waitsOn: 'event', because: 'asked' } });
    expect(r.parked?.letterId).toBeUndefined();
    expect((await owner.noticesRead({})).notices.some((n) => n.block.event === 'notice' && n.block.text.startsWith('Parked'))).toBe(false);

    await other.tell({ target: 's:watcher', line: 'build in progress' });
    expect((await listed(owner, 's:watcher'))?.parked?.waitsOn).toBe('event');
    await other.tell({ target: 's:watcher', line: 'build finished', urgent: true });
    await eventually(async () => (await listed(owner, 's:watcher'))?.parked === undefined, 5_000);
  });

  it('done when nothing is left: a closed handoff, or --done with a handoff it could not read #PL-14', async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    for (const k of ['s:c1', 's:c2', 's:c3']) await owner.createSession({ sessionKey: k });
    const c1 = await connectSession(w, 's:c1');
    const c2 = await connectSession(w, 's:c2');
    const c3 = await connectSession(w, 's:c3');
    expect(await c1.retire({ line: 'all landed', handoff: 'handoffs/x.md', handoffState: { state: 'closed', status: 'closed' } })).toMatchObject({ state: 'retired' });
    expect(await c2.retire({ line: 'all landed', handoff: 'handoffs/y.md', done: true, handoffState: { state: 'unread', why: 'no such file' } })).toMatchObject({ state: 'retired' });
    // Unread and not said done: parked, so nothing that still waits disappears.
    expect(await c3.retire({ line: 'round over', handoff: 'handoffs/z.md', handoffState: { state: 'unread', why: 'no such file' } })).toMatchObject({ state: 'parked', parked: { because: 'handoff_unread' } });
    expect((await archived(owner)).sort()).toEqual(['s:c1', 's:c2']);
    // Both at once is a mistake.
    await owner.createSession({ sessionKey: 's:c4' });
    const c4 = await connectSession(w, 's:c4');
    await expect(c4.retire({ line: 'x', done: true, park: 'y' })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('an implicit dispatcher or the retiring session’s own role cannot accept open work #PL-14', async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:worker' });
    const worker = await connectSession(w, 's:worker');
    await owner.setSessionRole('s:worker', 'builder');
    const request = { line: 'release pending', handoff: 'work.md', handoffState: { state: 'open' as const } };
    await expect(worker.retire({ ...request, to: 'role:builder' })).rejects.toMatchObject({ code: 'bad_request' });
    (w.gw as unknown as { resolveSessionUpstream: () => unknown }).resolveSessionUpstream = () => ({ kind: 'agent', sessionKey: 's:dispatcher' });
    expect(await worker.retire(request)).toMatchObject({ state: 'parked', handoff: { delivery: 'inbox' } });
    expect(await owner.retire({ sessionKey: 's:worker', line: 'released', done: true })).toMatchObject({ state: 'retired' });
  });

  it('an open handoff a session takes over retires as done #PL-14', async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:worker' });
    await owner.createSession({ sessionKey: 's:lead' });
    const worker = await connectSession(w, 's:worker');
    const lead = await connectSession(w, 's:lead');
    await lead.listenAdd({ kinds: ['tell'], channel: { via: 'queue' } });
    const r = await worker.retire({ line: 'merged; lead releases', to: 's:lead', handoff: 'handoffs/m.md', handoffState: { state: 'open', status: 'open', left: ['release'] } });
    expect(r).toMatchObject({ state: 'handing_off' });
    await lead.listenNext({});
    await eventually(async () => (await archived(owner)).includes('s:worker'), 5_000);
    expect((await listed(owner, 's:worker'))?.parked).toBeUndefined();
  });

  it('the owner parks a session a retire put away: it is put back, parked, no longer marked retired #PL-14', async () => {
    const w = await daemon({ raw: inboxRules });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:gone' });
    const gone = await connectSession(w, 's:gone');
    expect(await gone.retire({ line: 'materials left', done: true })).toMatchObject({ state: 'retired' });
    expect(w.gw.records.flag('retired:s:gone')).toBeTypeOf('string');
    // Done (not parking) is refused again as before.
    await expect(owner.retire({ sessionKey: 's:gone', line: 'again', done: true })).rejects.toMatchObject({ code: 'archived' });
    const r = await owner.retire({ sessionKey: 's:gone', line: 'materials left', park: 'install materials and device sign-in', handoff: 'handoffs:pets.md@abc1234' });
    expect(r).toMatchObject({ state: 'parked', parked: { because: 'owner', waitsOn: 'owner', what: 'install materials and device sign-in' } });
    const s = await listed(owner, 's:gone');
    expect(s?.archivedAt).toBeUndefined();
    expect(s?.parked).toMatchObject({ line: 'materials left' });
    expect(w.gw.records.flag('retired:s:gone')).toBeUndefined();
    expect((await owner.noticesRead({})).notices.some((n) => n.block.event === 'notice' && n.block.text.startsWith('Parked, waits on you: materials left'))).toBe(true);
    // A daemon restart keeps it parked (records flag), and the retention sweep keeps it.
    expect((w.gw as unknown as { retentionKeep(k: string, row: unknown, named: unknown): unknown }).retentionKeep('s:gone', { sessionKey: 's:gone' }, { owner: new Set(), configured: new Set(), keep: new Set(), channels: new Set() })).toBe('parked');
  });
});
