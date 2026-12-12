import { describe, expect, it } from 'vitest';
import type { SessionRetireAnswer } from '@agents-io/protocol';
import { LocalClient } from '@agents-io/kernel';
import { cleanups, daemon, type World } from './helpers.js';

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

    const r: SessionRetireAnswer = await alpha.retire({ line: 'README now uses pnpm; nothing left', handoff: 'handoffs:docs.md@e594b28' });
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
    const r = await solo.retire({ line: 'round done', handoff: 'handoffs/solo.md' });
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
