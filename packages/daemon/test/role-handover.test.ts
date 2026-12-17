import { describe, expect, it } from 'vitest';
import { SessionRoleHandoverAnswer, errors, type Origin, type SessionInfo } from '@agents-io/protocol';
import type { FakeTurnScript } from '@agents-io/testkit';
import { FEATURES, LocalClient, ModuleRegistry } from '@agents-io/kernel';
import type { KernelContext, ModuleManifest } from '@agents-io/protocol';
import { builtinModules } from '../src/bundle.js';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, until, type World } from './helpers.js';

/*
 * A role is an address, and a lead hands its role to a successor in one step (features `session.role.address`,
 * `session.role.handover`, `session.role.card`; INVARIANTS SI-12; docs/HOSTS.md §4.32b).
 */

const script: FakeTurnScript = async (t) => {
  t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
};

async function connectSession(w: World, sessionKey: string): Promise<LocalClient> {
  const { token } = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey, agent: 'default', machineId: null, bid: null });
  const client = await LocalClient.connect(w.config.socketPath, { token });
  cleanups.push(() => client.close());
  return client;
}

const listed = (w: World, key: string): SessionInfo | undefined => w.gw.sessions().find((s) => s.sessionKey === key);
const items = (w: World, target: string) =>
  w.gw.listen.manager.db.prepare("SELECT from_id AS fromId, summary, body, kind FROM listen_items WHERE target = ? AND state IN ('pending', 'delivered') ORDER BY seq").all(target) as { fromId: string; summary: string; body: string | null; kind: string }[];

const DISPLAY: Origin = { kind: 'peer', principal: { id: 'external:display', labels: ['external'] }, evidence: 'shared_secret', via: 'display', adapter: 'display' };

describe('a role is an address (session.role.address) #SI-12', () => {
  it('aio tell / ask role:<label> reach the live holder; with several the most recently active; none: a tell is held until the role is given, an ask is unknown_recipient #SI-12', async () => {
    const w = await daemon({ script });
    const owner = await w.client();
    expect(await owner.features()).toEqual(expect.arrayContaining(['session.role.address', 'session.role.handover', 'session.role.card']));
    expect(FEATURES).toEqual(expect.arrayContaining(['session.role.address', 'session.role.handover', 'session.role.card']));
    for (const k of ['s:lead', 's:lead2', 's:worker']) await owner.createSession({ sessionKey: k });
    const worker = await connectSession(w, 's:worker');

    await owner.setSessionRole('s:lead', 'xm lead');
    const told = await worker.tell({ target: 'role:xm  lead', line: 'build is green' });
    expect(told).toMatchObject({ role: 'xm lead', to: 's:lead', itemId: expect.any(String) });
    expect(items(w, 's:lead').map((i) => [i.fromId, i.summary])).toContainEqual(['s:worker', 'build is green']);

    // Two holders: the one most recently active takes it; one put away holds nothing.
    await owner.setSessionRole('s:lead2', 'xm lead');
    const db = (w.gw.hub.log as unknown as { db: import('node:sqlite').DatabaseSync }).db;
    db.prepare('UPDATE session_index SET last_at = ? WHERE session_key = ?').run(2_000, 's:lead2');
    db.prepare('UPDATE session_index SET last_at = ? WHERE session_key = ?').run(1_000, 's:lead');
    expect(w.gw.roleHolder('xm lead')).toBe('s:lead2');
    db.prepare('UPDATE session_index SET last_at = ? WHERE session_key = ?').run(3_000, 's:lead');
    expect(w.gw.roleHolder('xm lead')).toBe('s:lead');
    db.prepare('UPDATE session_index SET last_at = ? WHERE session_key = ?').run(4_000, 's:lead2');
    w.gw.archiveSession('s:lead2', true, { kind: 'system', principal: { id: 'host', labels: ['host'] }, evidence: 'device_only', via: 'host', adapter: 'host' });
    expect(w.gw.roleHolder('xm lead')).toBe('s:lead');

    // Nobody holds "reviewer": the tell is held on role:reviewer, the ask has no one to wait on.
    const held = await worker.tell({ target: 'role:reviewer', line: 'please look at #12' });
    expect(held).toMatchObject({ delivery: 'queued', role: 'reviewer', reason: expect.stringMatching(/held/) });
    expect(held.to).toBeUndefined();
    expect(items(w, 'role:reviewer').map((i) => i.summary)).toEqual(['please look at #12']);
    const asked = await worker.ask({ target: 'role:reviewer', line: 'ready?', waiter: { session: 's:worker' } });
    expect(asked).toMatchObject({ delivery: 'unknown_recipient', role: 'reviewer' });

    // Given the role: the held tell moves to the holder, with the role's card.
    await owner.createSession({ sessionKey: 's:rev' });
    await owner.setSessionRole('s:rev', 'reviewer');
    expect(items(w, 'role:reviewer')).toEqual([]);
    expect(items(w, 's:rev').map((i) => [i.fromId, i.summary])).toEqual([
      ['s:worker', 'please look at #12'],
      ['role:reviewer', 'You now hold the role "reviewer"'],
    ]);
  });

  it('a rule target { kind: "agent", role } is planned to the holder, held while none holds it (observe), skipped for answer standing #SI-12 #IR-1', async () => {
    const w = await daemon({
      script,
      raw: {
        rules: [
          { id: 'letters-to-lead', on: ['letter'], steps: [{ target: { kind: 'agent', role: 'xm lead' }, standing: 'observe' }] },
          { id: 'questions-to-lead', on: ['question'], when: { sessions: ['s:worker'] }, steps: [{ target: { kind: 'agent', sessionKey: 'role:xm lead' }, standing: 'answer', timeout: '60s' }, { after: '1m', target: { kind: 'inbox' } }] },
        ],
      },
    });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:lead' });
    await owner.createSession({ sessionKey: 's:worker' });
    // Listed as written.
    const rules = (await owner.rulesList({})).rules;
    expect(rules.find((r) => r.id === 'letters-to-lead')?.steps[0]?.target).toEqual({ kind: 'agent', role: 'xm lead' });
    // A runtime rule may name a role too.
    expect(await owner.rulesAdd({ id: 'stalls-to-lead', on: ['stalled'], steps: [{ target: { kind: 'agent', role: 'xm lead' }, standing: 'observe' }] })).toMatchObject({ rule: { id: 'stalls-to-lead' } });

    const sample = { event: 'letter' as const, sessionKey: 's:worker', isOwner: true };
    const none = await owner.rulesTest(sample);
    expect(none.plan.agentObserveSteps.map((s) => s.target)).toContainEqual({ kind: 'agent', sessionKey: 'role:xm lead' });
    const q = await owner.rulesTest({ event: 'question', sessionKey: 's:worker', isOwner: true, riskLevel: 'low' });
    expect(JSON.stringify(q)).toContain('no_role_holder');

    // A letter while nobody holds the role: held on the role's address; given the role, it reaches the holder.
    const worker = await connectSession(w, 's:worker');
    await worker.tell({ target: 'owner', line: 'the parser is done' });
    await until(() => items(w, 'role:xm lead').length === 1);
    await owner.setSessionRole('s:lead', 'xm lead');
    expect(items(w, 'role:xm lead')).toEqual([]);
    const plan = await owner.rulesTest(sample);
    expect(plan.plan.agentObserveSteps.map((s) => s.target)).toContainEqual({ kind: 'agent', sessionKey: 's:lead' });
  });

  it('a binding session: { role } dispatches into the holder (its own agent), and holds the input while none holds it #SI-12', async () => {
    const w = await daemon({
      script,
      raw: { policy: { owners: ['fake:alice'] }, bindings: [{ id: 'mail-to-lead', match: { channel: 'fake' }, on: 'dispatch', session: { role: 'xm lead' } }] },
    });
    const owner = await w.client();
    const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
    await w.chat.inject({ sender: alice, text: 'first, nobody leads' });
    await until(() => items(w, 'role:xm lead').length === 1);
    expect(items(w, 'role:xm lead')[0]!.summary).toBe('first, nobody leads');
    expect(w.gw.sessions().some((s) => s.sessionKey.startsWith('role:'))).toBe(false);

    await owner.createSession({ sessionKey: 's:lead' });
    await owner.setSessionRole('s:lead', 'xm lead');
    expect(items(w, 's:lead').map((i) => i.summary)).toContain('first, nobody leads');
    await w.chat.inject({ sender: alice, text: 'second, to the lead' });
    await until(() => w.gw.hub.log.read('s:lead', 0).some((e) => e.body.t === 'input.admitted' && JSON.stringify(e.body).includes('second, to the lead')));
  });
});

describe('aio role handover (session.role.handover) #SI-12', () => {
  it('manual owner sessions transfer the role but keep the original conversation', async () => {
    const w = await daemon({ raw: { sessionRetention: { manualOwnerSessions: true } }, script });
    const owner = await w.client();
    for (const sessionKey of ['s:first', 's:next']) await owner.createSession({ sessionKey });
    await owner.setSessionRole('s:first', 'project lead');
    const old = await connectSession(w, 's:first');
    const moved = await old.roleHandover({ role: 'project lead', to: 's:next' });
    expect(moved.retired).toBeUndefined();
    expect(w.gw.roleHolder('project lead')).toBe('s:next');
    expect(w.gw.index.archivedAt('s:first')).toBeUndefined();
    expect(items(w, 's:next').some((i) => i.body?.includes('(retired)'))).toBe(false);
  });

  it("keeps an outgoing holder's own question attached to its asking turn #SI-12 #RQ-1", async () => {
    const decisions: unknown[] = [];
    const w = await daemon({
      policy: { resolve: async () => ({ kind: 'human', principals: ['local:me'], routes: [] }) },
      raw: { policy: { owners: ['local:me'] } },
      script: async (t) => {
        if (t.inputs.some((i) => i.content.some((part) => part.type === 'text' && part.text === 'pick a sample'))) {
          t.emit({
            t: 'request.opened', requestId: 'sample', kind: 'question', title: 'Pick a sample',
            questions: [{ id: 'q', text: 'Which sample?' }], risk: {},
            allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false,
          });
          decisions.push(await t.waitDecision('sample'));
        }
        t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
      },
    });
    const owner = await w.client();
    for (const sessionKey of ['s:first', 's:next']) await owner.createSession({ sessionKey });
    await owner.setSessionRole('s:first', 'project lead');
    await owner.input('s:first', 'pick a sample');
    await until(() => w.gw.hub.snapshot('s:first').pendingRequests.length === 1);
    const [before] = (await owner.requestsList()).requests;
    const moved = await owner.roleHandover({ role: 'project lead', to: 's:next' });
    expect(moved.retired).toBeUndefined();
    expect(w.gw.index.archivedAt('s:first')).toBeUndefined();
    expect((await owner.requestsList()).requests).toEqual([before]);
    expect(decisions).toEqual([]);
    const decision = { kind: 'answer', answers: { q: 'sample A' } } as const;
    await owner.command({ type: 'resolve', sessionKey: 's:first', requestId: 'sample', expectedTurnId: before!.turnId, decision });
    await until(() => decisions.length === 1);
    expect(decisions).toEqual([decision]);
    expect((await owner.requestsList()).requests).toEqual([]);
  });

  it('resolves a role on creation and reassignment, rejects cycles and follows handover #SI-12', async () => {
    const world = await daemon({ script });
    const owner = await world.client();
    const host: Origin = { kind: 'system', principal: { id: 'host', labels: ['host'] }, evidence: 'device_only', via: 'host', adapter: 'host' };
    for (const key of ['lead', 'next', 'existing']) await owner.createSession({ sessionKey: key });
    await owner.setSessionRole('lead', 'team');
    await owner.setSessionRole('existing', 'review');
    await expect(owner.createSession({ sessionKey: 'missing', dispatchedBy: 'role:absent' })).rejects.toMatchObject({ code: 'not_found' });
    expect(listed(world, 'missing')).toBeUndefined();
    await owner.createSession({ sessionKey: 'child', dispatchedBy: 'role:team' });
    expect(world.gw.setSessionUpstream('existing', 'team', DISPLAY)).toMatchObject({ code: 'forbidden' });
    expect(world.gw.setSessionUpstream('existing', 'team', host).ok).toBe(true);
    expect(world.gw.setSessionUpstream('lead', 'review', host)).toMatchObject({ code: 'invalid' });
    for (const key of ['child', 'existing']) expect(listed(world, key)?.upstream).toMatchObject({ sessionKey: 'lead' });
    const moved = await owner.roleHandover({ role: 'team', to: 'next' });
    expect(moved.moved.children).toEqual(['child', 'existing']);
    for (const key of ['child', 'existing']) {
      expect(world.gw.resolveSessionUpstream(key, { liveOnly: true })).toMatchObject({ sessionKey: 'next' });
      expect(world.gw.setSessionUpstream(key, null, host).ok).toBe(true);
      expect(world.gw.resolveSessionUpstream(key).kind).toBe('owner');
    }
    expect(world.gw.setSessionUpstream('child', 'team', host).ok).toBe(true);
    const child = await connectSession(world, 'child');
    expect(await child.retire({ line: 'review complete', done: true })).toMatchObject({ handoff: { to: 'next', basis: 'upstream' } });
  });

  it('the holder hands over in one step: the role, its waits, listeners, queued items and dispatched sessions follow; the successor gets the card; the old holder retires #SI-12 #PL-13', async () => {
    const w = await daemon({ script });
    const owner = await w.client();
    for (const k of ['s:old', 's:new', 's:child', 's:worker']) await owner.createSession({ sessionKey: k });
    await owner.createSession({ sessionKey: 's:dispatched', dispatchedBy: 's:old' });
    const r0 = await owner.setSessionRole('s:old', 'xm lead', undefined, { scope: 'the xm client: board, tree, inspector', handoff: 'handoffs:xm.md@aaa' });
    expect(r0).toEqual({ sessionKey: 's:old', role: 'xm lead', card: { scope: 'the xm client: board, tree, inspector', handoff: 'handoffs:xm.md@aaa' } });
    expect(items(w, 's:old').find((i) => i.fromId === 'role:xm lead')?.body).toMatch(/scope: the xm client.*\nhandoff: handoffs:xm.md@aaa[\s\S]*lead skill/);

    const old = await connectSession(w, 's:old');
    await old.waitAdd({ child: { sessionKey: 's:child' }, waiter: { session: 's:old' }, events: ['finished'], until: 'end' });
    await old.listenAdd({ kinds: ['tell'], channel: { via: 'queue' } });
    const worker = await connectSession(w, 's:worker');
    await worker.tell({ target: 's:old', line: 'unread before the handover' });
    expect(w.gw.resolveSessionUpstream('s:dispatched')).toMatchObject({ kind: 'agent', sessionKey: 's:old' });

    const r = await old.roleHandover({ role: 'xm lead', to: 's:new', handoff: 'handoffs:xm.md@bbb' });
    expect(errors(SessionRoleHandoverAnswer, r)).toEqual([]);
    expect(r).toMatchObject({
      role: 'xm lead',
      from: 's:old',
      to: 's:new',
      handoff: 'handoffs:xm.md@bbb',
      card: { scope: 'the xm client: board, tree, inspector', handoff: 'handoffs:xm.md@bbb' },
      moved: { waits: 1, listeners: 1, children: ['s:child', 's:dispatched'] },
      notice: { delivery: expect.stringMatching(/queued|delivered/) },
      retired: { sessionKey: 's:old', archivedAt: expect.any(Number) },
    });
    expect(r.moved.items).toBeGreaterThanOrEqual(1);

    // The role moved; the old holder is put away.
    expect(listed(w, 's:new')).toMatchObject({ role: 'xm lead', roleCard: { handoff: 'handoffs:xm.md@bbb' } });
    expect(w.gw.index.get('s:old')?.role).toBeUndefined();
    expect(w.gw.index.archivedAt('s:old')).toEqual(expect.any(Number));
    // Its waits and the sessions it dispatched answer to the successor.
    expect(w.gw.waits.dispatcher.registry.list({ waiter: 's:new', state: 'active' }).map((x) => x.child.sessionKey)).toEqual(['s:child']);
    expect(w.gw.resolveSessionUpstream('s:child')).toMatchObject({ kind: 'agent', sessionKey: 's:new' });
    expect(w.gw.resolveSessionUpstream('s:dispatched')).toMatchObject({ kind: 'agent', sessionKey: 's:new' });
    expect(w.gw.sessions().find((s) => s.sessionKey === 's:dispatched')?.upstream).toMatchObject({ kind: 'agent', sessionKey: 's:new' });

    // The successor's queue: what waited for the old holder, and one card (the old holder's own card is not passed on).
    const neu = await connectSession(w, 's:new');
    const got = (await neu.listenNext({})).items;
    expect(got.map((i) => [i.from, i.summary])).toContainEqual(['s:worker', 'unread before the handover']);
    const cards = got.filter((i) => i.from === 'role:xm lead');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.summary).toBe('You now hold the role "xm lead", handed over by s:old: the xm client: board, tree, inspector; handoff: handoffs:xm.md@bbb');
    expect(cards[0]!.body).toMatch(/handed over by: s:old[\s\S]*sessions now answering to you: s:child, s:dispatched[\s\S]*lead skill/);

    // role:xm lead now reaches the successor.
    expect(await worker.tell({ target: 'role:xm lead', line: 'after' })).toMatchObject({ to: 's:new' });
  });

  it('the owner hands over by label, editing the card leaves the role where it is; refusals: not the holder, someone else, unknown, archived, ambiguous #SI-12', async () => {
    const w = await daemon({ script });
    const owner = await w.client();
    for (const k of ['s:a', 's:b', 's:c', 's:gone']) await owner.createSession({ sessionKey: k });
    await owner.setSessionRole('s:a', 'infra lead');

    // Editing the card does not move the role; the holder is told.
    expect(await owner.setSessionRole('s:a', 'infra lead', undefined, { scope: 'machines and k3s' })).toEqual({ sessionKey: 's:a', role: 'infra lead', card: { scope: 'machines and k3s' } });
    expect(items(w, 's:a').some((i) => i.summary === 'The card of your role "infra lead" changed: machines and k3s')).toBe(true);
    expect(await owner.setSessionRole('s:a', 'infra lead', undefined, { scope: null })).toEqual({ sessionKey: 's:a', role: 'infra lead' });

    // Who may: not a session that does not hold the role, not a holder for another's role, not another principal.
    const b = await connectSession(w, 's:b');
    await expect(b.roleHandover({ role: 'infra lead', to: 's:b' })).rejects.toMatchObject({ code: 'forbidden', detail: { reason: 'not_holder' } });
    const a = await connectSession(w, 's:a');
    await expect(a.roleHandover({ role: 'infra lead', to: 's:b', from: 's:c' })).rejects.toMatchObject({ code: 'forbidden', detail: { reason: 'not_holder' } });
    await expect(a.roleHandover({ role: 'docs lead', to: 's:b' })).rejects.toMatchObject({ code: 'forbidden', detail: { reason: 'not_holder' } });
    expect(await w.gw.handoverRole({ role: 'infra lead', to: 's:b' }, { origin: DISPLAY })).toMatchObject({ ok: false, code: 'forbidden', detail: { reason: 'not_owner' } });
    expect(w.gw.index.get('s:a')?.role).toBe('infra lead');

    // What the owner gets wrong.
    await expect(owner.roleHandover({ role: 'infra lead', to: 's:nope' })).rejects.toMatchObject({ code: 'not_found' });
    w.gw.archiveSession('s:gone', true, { kind: 'system', principal: { id: 'host', labels: ['host'] }, evidence: 'device_only', via: 'host', adapter: 'host' });
    await expect(owner.roleHandover({ role: 'infra lead', to: 's:gone' })).rejects.toMatchObject({ code: 'archived' });
    await expect(owner.roleHandover({ role: 'infra lead', to: 's:a' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(owner.roleHandover({ role: 'infra lead', to: 's:b', from: 's:c' })).rejects.toMatchObject({ code: 'not_holder' });
    await owner.setSessionRole('s:c', 'infra lead');
    await expect(owner.roleHandover({ role: 'infra lead', to: 's:b' })).rejects.toMatchObject({ code: 'ambiguous', detail: { holders: expect.arrayContaining(['s:a', 's:c']) } });

    // A host may; with --from it picks the holder.
    const h = await w.host({ name: 'board' });
    const r = await h.roleHandover({ role: 'infra lead', to: 's:b', from: 's:c' });
    expect(r).toMatchObject({ from: 's:c', to: 's:b', retired: { sessionKey: 's:c' } });
    expect(w.gw.index.get('s:b')?.role).toBe('infra lead');
    expect(w.gw.index.get('s:a')?.role).toBe('infra lead');

    // A role nobody holds: the owner gives it (nothing retires).
    expect(await owner.roleHandover({ role: 'docs lead', to: 's:b' })).toMatchObject({ role: 'docs lead', to: 's:b', moved: { waits: 0, listeners: 0 } });
  });

  it('a holder hands its role only to a session of the owner\'s: never into a conversation someone else holds #SI-12', async () => {
    let k!: KernelContext;
    const probe: ModuleManifest<undefined> = { id: 'probe', kind: 'feature', setup: (ctx) => ((k = ctx), {}) };
    const w = await daemon({ script, moduleRegistry: new ModuleRegistry([...builtinModules.modules, probe]) });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:lead' });
    await owner.createSession({ sessionKey: 's:next' });
    expect(await k.sessions.create({ opId: 'd-1', sessionKey: 'display:x', input: { content: [{ type: 'text', text: 'hi' }] } }, DISPLAY)).toMatchObject({ ok: true });
    await until(() => w.gw.sessions().some((s) => s.sessionKey === 'display:x'));
    await owner.setSessionRole('s:lead', 'xm lead');
    const lead = await connectSession(w, 's:lead');
    await expect(lead.roleHandover({ role: 'xm lead', to: 'display:x' })).rejects.toMatchObject({ code: 'forbidden', detail: { reason: 'not_owner_session' } });
    expect(w.gw.index.get('s:lead')?.role).toBe('xm lead');
    expect(await lead.roleHandover({ role: 'xm lead', to: 's:next' })).toMatchObject({ from: 's:lead', to: 's:next' });
  });

  it('aio role set --scope/--handoff, aio role list with the card, aio role handover: exit codes #SI-12', async () => {
    const w = await daemon({ script });
    const owner = await w.client();
    for (const k of ['s1', 's2']) await owner.createSession({ sessionKey: k });
    const sock = ['--socket', w.config.socketPath];
    const set = await cli(['role', 'set', ...sock, 's1', 'xm', 'lead', '--scope', 'the xm client', '--handoff', 'handoffs:xm.md@aaa']);
    expect(set).toMatchObject({ code: 0, out: 's1: xm lead — the xm client (handoff: handoffs:xm.md@aaa)\n' });
    const list = JSON.parse((await cli(['role', 'list', ...sock, '--json'])).out) as { roles: { session: string; card?: unknown }[] };
    expect(list.roles).toEqual([expect.objectContaining({ session: 's1', role: 'xm lead', card: { scope: 'the xm client', handoff: 'handoffs:xm.md@aaa' } })]);
    expect((await cli(['role', 'handover', ...sock, 'xm', 'lead', '--to', 'nope'])).code).toBe(65);
    const r = await cli(['role', 'handover', ...sock, 'xm', 'lead', '--to', 's2', '--handoff', 'handoffs:xm.md@bbb']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^role "xm lead" handed from s1 to s2 \(0 waits, 0 listeners, \d+ queued items\); card sent \((queued|delivered)\); s1 retired/);
    await expect(cli(['role', 'handover', ...sock, 'xm', 'lead'])).rejects.toBeTruthy();
  });

  it('moves armed and paused timers to the successor while preserving manual owner sessions #SI-12', async () => {
    const w = await daemon({ raw: { sessionRetention: { manualOwnerSessions: true } }, script });
    const owner = await w.client();
    for (const sessionKey of ['s:first', 's:next']) await owner.createSession({ sessionKey });
    await owner.setSessionRole('s:first', 'project lead');

    const now = Date.now();
    const armed = w.gw.listen.manager.addTimer({ target: 's:first', fireAt: now + 60_000, note: 'follow up release', madeBy: 'session:s:first', clientId: 'chk-1' });
    expect(armed.ok).toBe(true);
    const pausedRes = w.gw.listen.manager.addTimer({ target: 's:first', fireAt: now + 120_000, note: 'paused check', madeBy: 'session:s:first', clientId: 'chk-2' });
    expect(pausedRes.ok).toBe(true);
    if (pausedRes.ok) w.gw.listen.manager.pauseTimer(pausedRes.timer.id, 'manual');
    const dupOld = w.gw.listen.manager.addTimer({ target: 's:first', fireAt: now + 90_000, note: 'dup old', madeBy: 'session:s:first', clientId: 'chk-dup' });
    const dupNew = w.gw.listen.manager.addTimer({ target: 's:next', fireAt: now + 95_000, note: 'dup new', madeBy: 'session:s:next', clientId: 'chk-dup' });
    expect(dupOld.ok && dupNew.ok).toBe(true);

    const old = await connectSession(w, 's:first');
    const moved = await old.roleHandover({ role: 'project lead', to: 's:next' });
    expect(errors(SessionRoleHandoverAnswer, moved)).toEqual([]);
    expect(moved.retired).toBeUndefined();
    expect(w.gw.index.archivedAt('s:first')).toBeUndefined();
    expect(moved.moved).toMatchObject({ timers: 2 });

    const onOld = w.gw.listen.manager.listTimers({ target: 's:first' });
    expect(onOld.filter((t) => t.state === 'armed' || t.state === 'paused')).toEqual([]);
    const onNew = w.gw.listen.manager.listTimers({ target: 's:next' });
    expect(onNew.map((t) => [t.clientId, t.state, t.madeBy]).sort()).toEqual([
      ['chk-1', 'armed', 'session:s:next'],
      ['chk-2', 'paused', 'session:s:next'],
      ['chk-dup', 'armed', 'session:s:next'],
    ]);
  });
});
