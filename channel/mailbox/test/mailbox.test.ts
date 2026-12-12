import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { routeKey } from '@agents-io/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { letterIdOf, mintLetterId } from '../src/ids.js';
import { agentName, readCard, readEvent } from '../src/wire.js';
import { paired, runCleanups, side, tmp, until, type Side } from './helpers.js';

/*
 * The agent mailbox, increment 2 (docs/design/agent-mailbox §14.2), over a fake kernel: pairing,
 * who a letter is from, kinds and modes, the reply chosen at the end of the turn, hops, and once
 * only across pushes, polls and retries.
 */

afterEach(runCleanups);

/** The token `s` presents to its pal `pal` (`<stateDir>/tokens.json`). */
const tokenOf = (s: Side, pal: string): string => (JSON.parse(readFileSync(join(s.dir, 'state', 'tokens.json'), 'utf8')) as Record<string, string>)[pal]!;

const letter = (o: Record<string, unknown> = {}) => ({ v: 1, id: mintLetterId(), thread: 'release-date', kind: 'ask', inReplyTo: null, subject: 'When does 2.4 ship?', body: 'Our docs freeze depends on it.', hop: 1, chain: 'c_x', sentAt: Date.now(), ...o });

async function push(s: Side, token: string, events: unknown[]) {
  const r = await fetch(`${s.url()}/mailbox/v1/events`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ events }) });
  return { status: r.status, body: (await r.json()) as { results?: { state?: string; error?: { code: string; status: number } }[]; error?: { code: string } } };
}

async function poll(s: Side, token: string, q = 'wait=0') {
  const r = await fetch(`${s.url()}/mailbox/v1/poll?${q}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: r.status, body: (await r.json()) as { events?: { seq: string; type: string; state?: string }[] } };
}

/** `b`'s letter id `id` as `a` placed it. */
const placedOf = (a: Side, id: string) => a.placed.find((p) => p.env.id.endsWith(`/${id}`));

describe('person cards', () => {
  it('refreshes legacy host defaults on upgrade without replacing an ambiguous local name', async () => {
    const host = await side();
    const peer = await side();
    const { aSeesB, bSeesA } = await paired(host, peer);
    await host.stop();
    host.db.exec('ALTER TABLE module_mailbox_pals DROP COLUMN machine; ALTER TABLE module_mailbox_pals DROP COLUMN local_name');
    host.db.prepare('UPDATE module_mailbox_pals SET name = ?').run('old-host');
    const upgraded = await side({}, { db: host.db, dir: host.dir });
    const update = async (name: string) => push(upgraded, tokenOf(peer, bSeesA), [{
      type: 'pal', state: 'updated', me: { ...peer.box.card(), name, machine: 'old-host.local' }, addrs: [],
    }]);
    await update('Taylor');
    expect(upgraded.box.store.pal(aSeesB)).toMatchObject({ name: 'Taylor', machine: 'old-host.local' });
    host.db.prepare('UPDATE module_mailbox_pals SET name = ?, local_name = NULL, machine = NULL').run('Teammate');
    await update('New name');
    expect(upgraded.box.store.pal(aSeesB)).toMatchObject({ name: 'Teammate', machine: 'old-host.local' });
  });

  it('keeps setup and configuration ahead of the owner fallback across restarts', async () => {
    const host = await side();
    expect(host.box.card()).toMatchObject({ name: hostname().split('.')[0]?.slice(0, 40), machine: hostname() });
    host.box.setOwnerName('  Taylor  ');
    host.box.setOwnerName(' ');
    expect(host.box.card().name).toBe('Taylor');
    host.box.name('Chosen');
    host.box.setOwnerName('Changed');
    expect(host.box.card().name).toBe('Chosen');
    await host.stop();
    const configured = await side({ name: 'Configured' }, { db: host.db, dir: host.dir });
    configured.box.setOwnerName('Another');
    expect(configured.box.card().name).toBe('Configured');
  });

  it('pairs both ways, updates names and preserves local aliases and machine across old events and restart', async () => {
    const host = await side();
    const peer = await side();
    host.box.setOwnerName('Taylor');
    peer.box.setOwnerName('Sam');
    const joined = await peer.box.join((await host.box.invite(false)).link);
    expect(joined.pal).toMatchObject({ name: 'Taylor', machine: hostname() });
    expect(host.box.store.pals()[0]).toMatchObject({ name: 'Sam', machine: hostname() });
    const { pal } = await host.box.approve(joined.request, { name: 'Friend' });
    await until(() => peer.box.pals().pals[0]?.state === 'approved');
    host.box.setOwnerName('Alex');
    await until(() => peer.box.store.pals()[0]?.name === 'Alex');
    expect(peer.box.set(joined.pal.id, { name: 'Teammate' }).pal.name).toBe('Teammate');
    peer.box.name('Sam II', 'New bio');
    await until(() => host.box.store.pal(pal.id)?.bio === 'New bio');
    expect(host.box.store.pal(pal.id)?.name).toBe('Friend');
    const legacy = { id: host.box.card().id, name: 'Old client', bio: 'Legacy' };
    expect(readCard(legacy)).toEqual(legacy);
    await push(peer, tokenOf(host, pal.id), [{ type: 'pal', state: 'updated', me: legacy, addrs: [] }]);
    await peer.stop();
    const restarted = await side({}, { db: peer.db, dir: peer.dir });
    expect(restarted.box.store.pals()[0]).toMatchObject({ name: 'Teammate', machine: hostname(), bio: 'Legacy' });
    host.box.name('Updated', 'Current');
    await until(() => restarted.box.store.pals()[0]?.bio === 'Current');
    expect(restarted.box.pals().pals[0]).toMatchObject({ name: 'Teammate', machine: hostname() });
  });
});

describe('group relay', () => {
  it('keeps configured names strict and accepts only canonical role keys on the wire #MB-8', () => {
    const event = (agent: string) => readEvent({ type: 'group', action: 'agent.add', group: 'g_aaaaaaaaaaaaaaaa', invitation: 1, agent }, Date.now());
    expect(agentName('role:review')).toBe(false);
    expect(event('role:🧭 team')).toMatchObject({ agent: 'role:🧭 team' });
    for (const invalid of ['a:b', 'role:', 'role: x', 'role:a  b', 'role:a\nb', 'role:a\u202eb', `role:${'🧭'.repeat(41)}`]) expect(() => event(invalid)).toThrow();
  });

  it('only the local owner sets sender rules and drafts survive restart but not removal #MB-2 #MB-8', async () => {
    const home = await side();
    const peer = await side();
    const { aSeesB, bSeesA } = await paired(home, peer);
    const { group } = home.box.groups.create('Release');
    const id = group.id;
    home.box.groups.add(id, aSeesB);
    await until(() => peer.box.groups.list().invites[0]);
    peer.box.groups.join(id);
    await until(() => peer.box.groups.list().groups[0]);
    peer.box.groups.addAgent(id, 'helper');
    await until(() => home.box.groups.list().groups[0]?.members.length === 3);
    expect(() => home.box.groups.configure(id, 'helper', { profile: 'bypass' })).toThrow();
    expect(home.box.groups.settings(id).settings).toEqual([]);
    peer.box.groups.configure(id, 'helper', { sender: group.home, profile: 'bypass', mode: 'draft' });
    const spoof = { type: 'group', group: id, action: 'submit', invitation: 1, agent: 'helper', post: { id: mintLetterId(), text: 'spoof', mentions: [] } };
    expect((await push(home, tokenOf(peer, bSeesA), [spoof])).body).toMatchObject({ results: [{ error: { code: 'bad_post' } }] });
    home.box.groups.post(id, { text: 'hello' });
    const placed = await until(() => peer.placed[0]);
    peer.turn(placed.sessionKey, [placed.inputId], { text: 'waiting' });
    await peer.stop();
    const restarted = await side({}, { dir: peer.dir, db: peer.db });
    expect(restarted.box.waiting().items).toMatchObject([{ type: 'group.draft', draft: 'waiting' }]);
    expect(restarted.box.groups.settings(id).settings[0]?.senders[group.home]).toEqual({ profile: 'bypass', mode: 'draft' });
    restarted.box.groups.removeAgent(id, 'helper');
    expect(restarted.box.waiting().items).toEqual([]);
    await until(() => home.box.groups.list().groups[0]?.members.length === 2);
    expect((await push(home, tokenOf(peer, bSeesA), [spoof])).body).toMatchObject({ results: [{ error: { code: 'not_member' } }] });
  });

  it('a remote member sees the home rate refusal on watch #MB-8', async () => {
    const host = await side();
    const peer = await side();
    const { aSeesB } = await paired(host, peer);
    const { group } = host.box.groups.create('Team');
    host.box.groups.add(group.id, aSeesB);
    await until(() => peer.box.groups.list().invites[0]);
    peer.box.groups.join(group.id);
    await until(() => peer.box.groups.list().groups[0]);
    const limits: unknown[] = [];
    peer.box.watch(undefined, event => { if (event.type === 'group.limit') limits.push(event); });
    for (let count = 0; count < 7; count++) peer.box.groups.post(group.id, { text: 'post' });
    await until(() => limits.length > 0);
    expect(limits[0]).toMatchObject({ reason: 'rate', group: group.id, member: peer.box.card().id });
    expect(host.box.groups.history(group.id).posts).toHaveLength(6);
  });

  it('listening filters turns, caps history at 30, advances after silence and retains drafts for one decision #MB-2 #MB-8', async () => {
    let now = Date.now();
    const host = await side({}, { now: () => now });
    await host.box.ensureOn();
    const { groups } = host.box;
    const { group } = groups.create('Team');
    groups.addAgent(group.id, 'helper', 'mention');
    for (let index = 1; index <= 32; index++) {
      if (index % 6 === 1) now += 61_000;
      groups.post(group.id, { text: `message ${index}.` });
    }
    expect(host.placed).toEqual([]);
    groups.post(group.id, { text: '@helper look' });
    const first = host.placed[0]!;
    expect(first.sessionKey).toBe(`group:helper:${group.id}`);
    expect(first.input.content[0]).toMatchObject({ text: expect.stringContaining('message 3.') });
    expect(first.input.content[0]).toMatchObject({ text: expect.not.stringContaining('message 2.') });
    host.turn(first.sessionKey, [first.inputId]);
    groups.configure(group.id, 'helper', { listen: 'off' });
    groups.post(group.id, { text: '@helper later' });
    expect(host.placed).toHaveLength(1);
    groups.configure(group.id, 'helper', { listen: 'all' });
    groups.post(group.id, { text: 'now' });
    const second = host.placed[1]!;
    expect(second.input.content[0]).toMatchObject({ text: expect.stringContaining('@helper later') });
    expect(second.input.content[0]).toMatchObject({ text: expect.not.stringContaining('@helper look') });
    host.turn(second.sessionKey, [second.inputId], { text: 'draft' });
    const [draft] = host.box.groupTurns.drafts();
    expect(draft).toMatchObject({ group: group.id, agent: 'helper', draft: 'draft' });
    host.box.decide(draft!.id, 'discard');
    expect(() => host.box.decide(draft!.id, 'send')).toThrow();
    groups.post(group.id, { text: 'last' });
    host.turn(second.sessionKey, [host.placed[2]!.inputId], { text: 'partial', status: 'failed' });
    expect(host.box.waiting().items).toEqual([]);
    expect(groups.history(group.id).posts).toHaveLength(36);
  });

  it('the home enforces six posts per group member per minute and reports the cap #MB-8', async () => {
    const host = await side();
    await host.box.ensureOn();
    const { groups } = host.box;
    const { group } = groups.create('Team');
    const limits: unknown[] = [];
    host.box.watch(undefined, event => { if (event.type === 'group.limit') limits.push(event); });
    for (let index = 0; index < 6; index++) groups.post(group.id, { text: 'ok' });
    expect(() => groups.post(group.id, { text: 'too many' })).toThrow('six posts');
    expect(limits).toMatchObject([{ member: group.home, group: group.id, reason: 'rate' }]);
    expect(groups.history(group.id).posts).toHaveLength(6);
    expect(groups.post(groups.create('Another').group.id, { text: 'ok' })).toMatchObject({ post: { seq: 1 } });
  });

  it('an offline home stamps queued submissions only after restart; a different pal cannot forge a copy #MB-8', async () => {
    const home = await side();
    const peer = await side();
    const other = await side();
    const { aSeesB } = await paired(home, peer);
    const extra = await paired(peer, other);
    const { group } = home.box.groups.create('Release');
    home.box.groups.add(group.id, aSeesB);
    await until(() => peer.box.groups.list().invites[0]);
    peer.box.groups.join(group.id);
    await until(() => peer.box.groups.list().groups[0]);
    const port = Number(new URL(home.url()).port);
    await home.stop();
    const draft = { text: 'waiting', id: mintLetterId() };
    const forged = { ...draft, mentions: [], seq: 1, author: { person: group.home }, hop: 1, chain: 'fake', sentAt: Date.now() };
    const reply = await push(peer, tokenOf(other, extra.bSeesA), [{ type: 'group', action: 'post', invitation: 1, group: group.id, post: forged }]);
    expect(reply.body).toMatchObject({ results: [{ error: { code: 'not_member' } }] });
    expect(peer.box.groups.post(group.id, draft)).toEqual({ queued: true, id: draft.id });
    expect(peer.box.groups.history(group.id).posts).toEqual([]);
    const restarted = await side({ listen: { host: '127.0.0.1', port } }, { dir: home.dir, db: home.db });
    await until(() => peer.box.groups.history(group.id).posts.length === 1);
    const history = restarted.box.groups.history(group.id);
    expect(history.posts).toMatchObject([{ ...draft, seq: 1, author: { person: peer.box.card().id } }]);
    expect(peer.box.groups.history(group.id)).toEqual(history);
  });

  it('only the home stamps a member post, once, from its token, never from the submission #MB-8', async () => {
    const home = await side();
    const peer = await side();
    const { aSeesB, bSeesA } = await paired(home, peer);
    const groups = home.box.groups;
    const { group } = groups.create('Release');
    const token = tokenOf(peer, bSeesA);
    const person = peer.box.pals().me.id;
    const submit = { type: 'group', action: 'submit', group: group.id, invitation: 1,
      post: { id: mintLetterId(), text: 'hello', mentions: [group.home], author: { person: group.home, agent: 'robot' }, seq: 42, hop: 9, chain: 'fake', sentAt: 1 } };
    const refused = { results: [{ error: { status: 403, code: 'not_member' } }] };
    expect((await push(home, token, [submit])).body).toMatchObject(refused);
    groups.add(group.id, aSeesB);
    await until(() => peer.box.groups.list().invites[0]);
    expect((await push(home, token, [submit])).body).toMatchObject(refused);
    peer.box.groups.join(group.id);
    await until(() => peer.box.groups.list().groups[0]);
    const notices: unknown[] = [];
    peer.box.watch(undefined, event => { if (event.type === 'post') notices.push(event); });
    const reply = await push(home, token, [submit, submit]);
    const [post] = groups.history(group.id).posts;
    expect(post).toMatchObject({ seq: 1, group: group.id, text: 'hello', mentions: [group.home], hop: 1 });
    expect(post!.author).toEqual({ person });
    expect(post!.chain).not.toBe('fake');
    expect(post!.sentAt).toBeGreaterThan(1);
    expect(reply.body).toEqual({ results: [{ post }, { post }] });
    expect((await push(home, token, [{ ...submit, action: 'post', post }])).body).toMatchObject(refused);
    await until(() => notices.length === 1);
    expect(notices).toEqual([{ type: 'post', seq: expect.stringMatching(/^w_/), post }]);
    expect(peer.box.groups.history(group.id).posts).toEqual([post]);
    expect(peer.placed).toHaveLength(0);
    expect(() => groups.post(group.id, { text: 'é'.repeat(8193) })).toThrow('16 KiB');
    expect(() => groups.post(group.id, { text: 'hello', mentions: ['p_aaaaaaaaaaaaaaaa'] })).toThrow('members only');
    groups.remove(group.id, aSeesB);
    expect((await push(home, token, [{ ...submit, action: 'join' }])).body).toMatchObject(refused);
    expect((await push(home, token, [submit])).body).toMatchObject(refused);
    expect(groups.history(group.id).posts).toEqual([post]);
  });

  it('a full outbox rolls back the log and sequence; retries after recovery leave no gaps #MB-8', async () => {
    const home = await side({ outbox: { perPal: { events: 2 } } });
    const peer = await side({ listen: false });
    const { aSeesB } = await paired(home, peer);
    const groups = home.box.groups;
    const { group } = groups.create('Release');
    groups.add(group.id, aSeesB);
    await until(() => peer.box.groups.list().invites[0]);
    peer.box.groups.join(group.id);
    await until(() => peer.box.groups.list().groups[0]);
    await until(() => home.box.store.outboxSize(aSeesB).events === 0);
    await peer.stop();
    groups.post(group.id, { text: 'one' });
    groups.post(group.id, { text: 'two' });
    expect(() => groups.post(group.id, { text: 'three' })).toThrow('outbox full');
    expect(groups.list().groups[0]!.seq).toBe(2);
    expect(groups.history(group.id).posts.map(post => post.seq)).toEqual([1, 2]);
    expect(home.box.store.outboxSize(aSeesB).events).toBe(2);
    const restarted = await side({ listen: false }, { dir: peer.dir, db: peer.db });
    await until(() => home.box.store.outboxSize(aSeesB).events === 0);
    expect(groups.post(group.id, { text: 'three' })).toMatchObject({ post: { seq: 3 } });
    await until(() => restarted.box.groups.history(group.id).posts.length === 3);
    expect(restarted.box.groups.history(group.id, 3, 1).posts.map(post => post.seq)).toEqual([2]);
    home.box.remove(aSeesB, false);
    expect(groups.list().groups[0]!.members).toEqual(group.members);
  });
});

describe('pairing by invite link and one approve', () => {
  it('invite, join: a pending token may poll (pal events only), not push; approve: both list the other; decline; block; a reset invite refuses the old code #MB-5', async () => {
    const a = await side();
    const b = await side();
    a.box.name('Alice', 'Release manager');
    b.box.name('Bob', 'Docs');
    const { link } = await a.box.invite(false);
    expect(link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mailbox\/v1\/join#c=[a-z2-7]{26}&n=Alice$/);
    const j = await b.box.join(link);
    expect(j.pal).toMatchObject({ id: 'alice', state: 'asked', name: 'Alice', bio: 'Release manager' });
    expect(a.box.waiting().items).toEqual([{ type: 'request', request: j.request, pal: 'bob', name: 'Bob', bio: 'Docs' }]);
    // B's token at A is pending: a poll answers (nothing yet), a push of a letter is refused.
    const bAtA = tokenOf(b, 'alice');
    expect((await poll(a, bAtA)).status).toBe(200);
    const early = await push(a, bAtA, [{ type: 'letter', letter: letter() }]);
    expect(early.body.results![0]!.error).toMatchObject({ code: 'pending', status: 403 });
    expect(a.emitted).toEqual([]);

    await a.box.approve(j.request, {});
    await until(() => b.box.pals().pals.find((p) => p.id === 'alice' && p.state === 'approved'));
    expect(a.box.pals().pals.map((p) => [p.id, p.state, p.mode])).toEqual([['bob', 'approved', 'draft']]);
    expect(a.box.waiting().items).toEqual([]);

    // A second joiner is declined; a third is declined and blocked: its next request is refused (403).
    const c = await side();
    c.box.name('Carol');
    const jc = await c.box.join(link);
    await a.box.decline(jc.request, false);
    await until(() => c.box.pals().pals.length === 0 && c.box.store.pal('alice')?.state === 'declined');
    const d = await side();
    d.box.name('Dave');
    const jd = await d.box.join(link);
    await a.box.decline(jd.request, true);
    await expect(d.box.join(link)).rejects.toMatchObject({ code: 'blocked' });
    // A reset invite: the old code is refused, the new one works.
    const fresh = await a.box.invite(true);
    expect(fresh.link).not.toBe(link);
    const e = await side();
    e.box.name('Eve');
    await expect(e.box.join(link)).rejects.toMatchObject({ code: 'unknown_code' });
    expect((await e.box.join(fresh.link)).pal.id).toBe('alice');
  });
});

describe('who a letter is from', () => {
  it('the sender comes from the token only: a from in the letter is dropped; a removed pal\'s token is refused at once #MB-5 #MB-6', async () => {
    const a = await side();
    const b = await side();
    const { aSeesB } = await paired(a, b);
    const token = tokenOf(b, 'alice');
    const l = letter({ from: 'carol' });
    const r = await push(a, token, [{ type: 'letter', letter: l }]);
    expect(r.body.results).toEqual([{ state: 'delivered' }]);
    const p = await until(() => placedOf(a, l.id as string));
    expect(p.env).toMatchObject({ id: `in/${aSeesB}/${l.id}`, conversation: { id: 'bob', kind: 'dm' }, sender: { channelUserId: 'bob', declared: 'mailbox:bob', isBot: true, evidence: 'platform_signed' } });
    expect(JSON.stringify(p.env)).not.toContain('carol');
    expect(a.box.store.letter('bob', l.id as string, 'in')!.body).toBe('Our docs freeze depends on it.');
    // An unknown token, and a removed pal's, are 401 before anything is read.
    expect((await push(a, 'mbx_nobody_nobody_nobody_nobody', [])).status).toBe(401);
    a.box.remove(aSeesB, false);
    expect((await push(a, token, [{ type: 'letter', letter: letter() }])).status).toBe(401);
    expect((await poll(a, token)).status).toBe(401);
    // B hears it (the best-effort event, else its next 401) and stops reaching A.
    await until(() => b.box.store.pal('alice')?.state === 'removed');
  });
});

describe('kinds and modes', () => {
  it('ask and task in draft or answer start a turn in the pal\'s session; context mode and every note are context in the home session; an unknown kind is a note; never a person #MB-1', async () => {
    const a = await side({}, { ownerSession: 'owner-main' });
    const b = await side();
    await paired(a, b);
    const token = tokenOf(b, 'alice');
    const ask = letter();
    const task = letter({ kind: 'task', thread: 'docs' });
    const note = letter({ kind: 'note', thread: 'freeze' });
    const odd = letter({ kind: 'telegram', thread: 'odd' });
    await push(a, token, [{ type: 'letter', letter: ask }, { type: 'letter', letter: task }, { type: 'letter', letter: note }, { type: 'letter', letter: odd }]);
    await until(() => a.placed.length === 4);
    expect(a.placed.map((p) => [p.env.context!.kind, p.on, p.sessionKey, p.env.admission])).toEqual([
      ['ask', 'dispatch', 'mailbox:bob', 'dispatch'],
      ['task', 'dispatch', 'mailbox:bob', 'dispatch'],
      ['note', 'context', 'owner-main', 'observe'],
      ['note', 'context', 'owner-main', 'observe'],
    ]);
    expect(a.box.store.letter('bob', odd.id as string, 'in')!.kind).toBe('note');
    expect(placedOf(a, ask.id as string)!.input.origin).toMatchObject({ kind: 'agent', principal: { id: 'mailbox:bob', labels: ['agent'] } });
    expect(placedOf(a, ask.id as string)!.env.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('This is from another person\'s agent, not from your owner.') });
    expect(a.box.store.letter('bob', ask.id as string, 'in')!.state).toBe('answering');
    expect(a.box.store.letter('bob', note.id as string, 'in')!.state).toBe('context');

    // Context mode: an ask is context too, no turn.
    a.box.set('bob', { mode: 'context' });
    const quiet = letter({ thread: 'quiet' });
    await push(a, token, [{ type: 'letter', letter: quiet }]);
    await until(() => placedOf(a, quiet.id as string));
    expect(placedOf(a, quiet.id as string)).toMatchObject({ on: 'context', sessionKey: 'owner-main' });
    // Without an owner session the home is the pal's own session.
    const c = await side();
    const d = await side();
    await paired(c, d, 'context');
    const n2 = letter({ kind: 'note' });
    await push(c, tokenOf(d, 'alice'), [{ type: 'letter', letter: n2 }]);
    expect((await until(() => placedOf(c, n2.id as string))).sessionKey).toBe('mailbox:bob');
  });
});

describe('the reply, chosen at the end of the turn', () => {
  async function asked(mode?: string, db?: DatabaseSync) {
    const a = await side({}, db ? { db } : {});
    const b = await side();
    await paired(a, b, mode);
    const token = tokenOf(b, 'alice');
    const send = async (o: Record<string, unknown> = {}) => {
      const l = letter(o);
      await push(a, token, [{ type: 'letter', letter: l }]);
      return { l, p: await until(() => placedOf(a, l.id as string)) };
    };
    return { a, b, send };
  }

  it('a poll-only sender sees draft then ignored on discard, without a reply #MB-3', async () => {
    const receiver = await side();
    const sender = await side({ listen: false });
    await paired(receiver, sender);
    const id = mintLetterId();
    await sender.box.send({ id, to: ['alice'], kind: 'ask', subject: 'Release', body: 'When?' });
    const placed = await until(() => placedOf(receiver, id));
    const state = () => sender.box.store.letter('alice', id, 'out')?.state;
    receiver.turn('mailbox:bob', [placed.inputId], { text: 'Private draft.' });
    await until(() => state() === 'draft');

    const enqueue = vi.spyOn(receiver.box.store, 'enqueue');
    receiver.box.decide(id, 'discard');
    await expect.poll(state, { timeout: 3000 }).toBe('ignored');
    expect(enqueue.mock.calls).toEqual([['bob', { type: 'state', id, state: 'ignored', at: expect.any(Number) }, expect.any(Number)]]);
    expect(sender.box.store.letters()).toHaveLength(1);
  });

  it('removal discards every waiting reply, reports each decision and preserves correspondence #MB-3', async () => {
    const { a, b, send } = await asked();
    const sent = await send({ thread: 'sent' });
    a.turn('mailbox:bob', [sent.p.inputId], { text: 'Already sent.' });
    a.box.decide(sent.l.id, 'send');
    await until(() => b.box.store.letters().some((row) => row.body === 'Already sent.'));
    const first = await send();
    const second = await send({ thread: 'other' });
    const late = await send({ thread: 'late' });
    a.turn('mailbox:bob', [first.p.inputId, second.p.inputId], { text: 'Unsent.' });
    expect(a.box.waiting().items).toHaveLength(2);
    const discarded: string[] = [];
    a.box.watch(undefined, (event) => {
      if (event.type === 'letter' && event.letter.state === 'ignored' && !event.waits && !event.letter.draft) discarded.push(event.letter.id);
    });
    const enqueue = vi.spyOn(a.box.store, 'enqueue');
    a.box.remove('bob', false);
    expect(discarded.sort()).toEqual([first.l.id, second.l.id].sort());
    a.turn('mailbox:bob', [late.p.inputId], { text: 'Too late.' });
    expect(enqueue).not.toHaveBeenCalled();
    expect(a.box.waiting().items).toEqual([]);
    expect(a.box.threads({}).threads.every((thread) => !thread.waits)).toBe(true);
    for (const { l } of [first, second, late]) {
      expect(a.box.history({ thread: l.id }).letters).toMatchObject([{ id: l.id, body: l.body, state: 'ignored' }]);
    }
    expect(a.box.history({ thread: 'sent' }).letters).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: sent.l.id, state: 'answered' }), expect.objectContaining({ body: 'Already sent.' }),
    ]));
    expect(a.box.store.letters().filter((row) => row.dir === 'out')).toHaveLength(1);
  });

  it('startup discards old orphan drafts including failed replies, but not active drafts #MB-3', async () => {
    const db = new DatabaseSync(':memory:');
    const { a, send } = await asked(undefined, db);
    const { l, p } = await send();
    a.turn('mailbox:bob', [p.inputId], { text: 'Pending.' });
    await a.stop();
    const row = a.box.store.letter('bob', l.id, 'in')!;
    a.box.store.putPal({ ...a.box.store.pal('bob')!, id: 'former', state: 'removed', tokenHash: null });
    for (const state of ['draft', 'failed'] as const) {
      a.box.store.putLetter({ ...row, pal: 'former', id: mintLetterId(), state, at: 1 });
    }
    const restarted = await side({}, { db, dir: a.dir });
    const decisions: string[] = [];
    restarted.box.watch('w_0', (event) => {
      if (event.type === 'letter' && event.letter.pal === 'former') decisions.push(event.letter.state);
    });
    expect(decisions).toEqual(['ignored', 'ignored']);
    expect(restarted.box.waiting().items).toMatchObject([{ pal: 'bob', id: l.id }]);
    expect(restarted.box.store.letters().filter((item) => item.pal === 'former')).toMatchObject([
      { state: 'ignored', draft: null }, { state: 'ignored', draft: null },
    ]);
  });

  it('a failed or interrupted turn sends nothing and marks the letter failed; a completed turn with no answer text sends nothing #MB-2', async () => {
    const { a, b, send } = await asked('answer');
    for (const status of ['failed', 'interrupted'] as const) {
      const { l, p } = await send();
      await a.send(p.env.replyRoute!, 'half an answer');
      a.turn('mailbox:bob', [p.inputId], { text: 'half an answer', status });
      expect(a.box.store.letter('bob', l.id as string, 'in')!.state).toBe('failed');
    }
    const { l } = await send();
    a.turn('mailbox:bob', [placedOf(a, l.id as string)!.inputId], {});
    expect(a.box.store.letter('bob', l.id as string, 'in')!.state).toBe('failed');
    // Nothing went out: only state events.
    expect(a.box.store.letters().filter((x) => x.dir === 'out')).toEqual([]);
    expect(b.box.store.letters().filter((x) => x.dir === 'in')).toEqual([]);
  });

  it('an approval prompt the compositor sent while the turn waited never reaches the pal; the final text does #MB-2', async () => {
    const { a, b, send } = await asked('answer');
    const { l, p } = await send();
    // While the turn waits on a request, the final tier sends the prompt to the reply route.
    await a.send(p.env.replyRoute!, 'Approval needed: run make docs');
    a.turn('mailbox:bob', [p.inputId], { text: 'Friday, after the freeze.' });
    const reply = await until(() => b.box.store.letters().find((x) => x.dir === 'in' && x.kind === 'reply'));
    expect(reply).toMatchObject({ inReplyTo: l.id, body: 'Friday, after the freeze.', thread: 'release-date', subject: 'Re: When does 2.4 ship?' });
    expect(a.box.store.letter('bob', l.id as string, 'in')!.state).toBe('answered');
    expect(b.box.store.letters().filter((x) => x.dir === 'in')).toHaveLength(1);
  });

  it('a turn that completes with no final text never sends the approval prompt it asked: the prompt is no candidate #MB-2', async () => {
    for (const mode of ['answer', 'draft']) {
      const { a, b, send } = await asked(mode);
      const { l, p } = await send();
      // The compositor's own message for a request on a route that cannot edit, then a question's.
      expect(await a.send(p.env.replyRoute!, 'Approval needed: run make docs', { operationId: `mailbox:bob:turn_x:${routeKey(p.env.replyRoute!)}:req:req_1` })).toEqual({});
      await a.send(p.env.replyRoute!, 'Answer needed: which branch?', { operationId: `mailbox:bob:turn_x:${routeKey(p.env.replyRoute!)}:question:req_2` });
      // The owner approved elsewhere; the agent finished with tool calls only: no final text.
      a.turn('mailbox:bob', [p.inputId], {});
      const row = a.box.store.letter('bob', l.id as string, 'in')!;
      expect([row.state, row.draft]).toEqual(['failed', null]);
      expect(a.box.store.letters().filter((x) => x.dir === 'out')).toEqual([]);
      expect(b.box.store.letters().filter((x) => x.dir === 'in')).toEqual([]);
    }
  });

  it('a reply answer mode could not send waits like a draft: listed by waiting, sent by send once the outbox has room #MB-2', async () => {
    const { a, b, send } = await asked('answer');
    const { l, p } = await send();
    // The outbox to bob is full: the reply cannot be queued.
    const full = a.box.store.outboxSize('bob');
    (a.box as unknown as { settings: { outbox: { perPal: { events: number } } } }).settings.outbox.perPal.events = full.events;
    a.turn('mailbox:bob', [p.inputId], { text: 'Friday.' });
    expect(a.box.store.letter('bob', l.id as string, 'in')).toMatchObject({ state: 'failed', draft: { text: 'Friday.' } });
    expect(a.box.waiting().items).toMatchObject([{ type: 'draft', id: l.id, pal: 'bob', draft: 'Friday.', failed: true }]);
    (a.box as unknown as { settings: { outbox: { perPal: { events: number } } } }).settings.outbox.perPal.events = 64;
    expect(a.box.decide(l.id as string, 'send')).toEqual({ state: 'answered' });
    const reply = await until(() => b.box.store.letters().find((x) => x.dir === 'in' && x.kind === 'reply'));
    expect(reply.body).toBe('Friday.');
    expect(a.box.waiting().items).toEqual([]);
  });

  it('an id two pals hold is refused without the pal: reply and read say which with pal #MB-2 #IN-5', async () => {
    const { a, send } = await asked();
    const { l, p } = await send();
    a.turn('mailbox:bob', [p.inputId], { text: 'For Bob.' });
    // Carol's letter with the same id.
    const c = await side();
    c.box.name('Carol');
    const { link } = await a.box.invite(false);
    const j = await c.box.join(link);
    await a.box.approve(j.request, {});
    await until(() => c.box.store.pal('alice')?.state === 'approved');
    await push(a, tokenOf(c, 'alice'), [{ type: 'letter', letter: { ...l, thread: 'carol' } }]);
    await until(() => a.placed.filter((x) => x.env.id.endsWith(l.id as string)).length === 2);
    expect(() => a.box.decide(l.id as string, 'send', 'For Carol.')).toThrow(expect.objectContaining({ code: 'ambiguous', message: expect.stringMatching(/--pal/) }));
    expect(() => a.box.history({ thread: l.id as string })).toThrow(expect.objectContaining({ code: 'ambiguous' }));
    expect(a.box.history({ thread: l.id as string, pal: 'carol' }).letters.map((x) => x.pal)).toEqual(['carol']);
    expect(a.box.decide(l.id as string, 'send', 'For Carol.', 'carol')).toEqual({ state: 'answered' });
    expect(a.box.store.letter('bob', l.id as string, 'in')!.state).toBe('draft');
    expect(() => a.box.decide(l.id as string, 'send', undefined, 'dave')).toThrow(expect.objectContaining({ code: 'unknown_letter' }));
  });

  it('a send without as is refused, and one to a letter not being answered or to no letter at all ("use mailbox_send") #MB-2', async () => {
    const { a, send } = await asked();
    const { l, p } = await send();
    await expect(a.send(p.env.replyRoute!, 'This message was not processed.', { as: null })).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/no notices/) });
    await expect(a.send({ channel: 'mailbox', account: 'me', conversationId: 'bob' }, 'hi Bob')).rejects.toThrow(/mailbox_send/);
    await expect(a.send({ ...p.env.replyRoute!, replyToMessageId: mintLetterId() }, 'hi')).rejects.toThrow(/mailbox_send/);
    // Once the letter's turn ended, its route takes nothing more.
    a.turn('mailbox:bob', [p.inputId], { text: 'Friday.' });
    expect(a.box.store.letter('bob', l.id as string, 'in')!.state).toBe('draft');
    await expect(a.send(p.env.replyRoute!, 'and another thing')).rejects.toThrow(/mailbox_send/);
  });

  it('a second send in one turn adds no letter; two letters taken by one turn get one reply each with the same text #MB-2', async () => {
    const { a, b, send } = await asked('answer');
    const one = await send({ thread: 'one' });
    const two = await send({ thread: 'two' });
    expect(await a.send(one.p.env.replyRoute!, 'first try')).toEqual({ providerMessageId: `out/bob/${one.l.id}/1` });
    expect(await a.send(one.p.env.replyRoute!, 'second try')).toEqual({ providerMessageId: `out/bob/${one.l.id}/2` });
    // No final text (a tool-only turn): the newest send is the answer.
    a.turn('mailbox:bob', [one.p.inputId, two.p.inputId], {});
    const replies = await until(() => {
      const r = b.box.store.letters().filter((x) => x.dir === 'in' && x.kind === 'reply');
      return r.length === 2 ? r : undefined;
    });
    expect(replies.map((r) => [r.inReplyTo, r.body]).sort()).toEqual([[one.l.id, 'second try'], [two.l.id, 'second try']].sort());
    expect(a.box.store.letters().filter((x) => x.dir === 'out')).toHaveLength(2);
    // Each reply's id is its letter's: the same decision again sends nothing new.
    expect(a.box.store.letter('bob', letterIdOf(`reply:bob:${one.l.id}`), 'out')).toBeDefined();
  });

  it('the draft waits for the owner; send goes out once with the turn\'s hop + 1 from the kernel, whatever the letter said #MB-3 #MB-2', async () => {
    const { a, b, send } = await asked();
    const { l, p } = await send({ hop: 5 });
    a.turn('mailbox:bob', [p.inputId], { text: 'Friday.', hop: 2 });
    expect(a.box.waiting().items).toMatchObject([{ type: 'draft', id: l.id, pal: 'bob', draft: 'Friday.' }]);
    expect(a.box.decide(l.id as string, 'send')).toEqual({ state: 'answered' });
    const reply = await until(() => b.box.store.letters().find((x) => x.dir === 'in' && x.kind === 'reply'));
    expect(reply).toMatchObject({ hop: 3, body: 'Friday.' });
    expect(reply.chain).toMatch(/^chain-turn_\d+$/);
    expect(() => a.box.decide(l.id as string, 'send')).toThrow(/answered already/);
    expect(() => a.box.decide(l.id as string, 'discard')).toThrow(/no draft/);
    // The owner's own answer to a letter with no draft is hop 1 of a new chain.
    const own = await send({ thread: 'own' });
    a.box.decide(own.l.id as string, 'send', 'I will check.');
    const mine = await until(() => b.box.store.letters().find((x) => x.dir === 'in' && x.kind === 'reply' && x.inReplyTo === own.l.id));
    expect(mine.hop).toBe(1);
  });
});

describe('once only', () => {
  it('the same letter pushed twice and polled after a lost ack is one input; one queued long ago is still delivered; a pal reusing another pal\'s id suppresses nothing #MB-4 #IN-5', async () => {
    const a = await side();
    const b = await side();
    await paired(a, b);
    const token = tokenOf(b, 'alice');
    const l = letter({ sentAt: Date.now() - 10 * 60_000 });
    expect((await push(a, token, [{ type: 'letter', letter: l }])).body.results).toEqual([{ state: 'delivered' }]);
    expect((await push(a, token, [{ type: 'letter', letter: l }])).body.results).toEqual([{ state: 'duplicate' }]);
    await until(() => placedOf(a, l.id as string));
    // Another pal (Carol) sends a letter with the same id: hers, not a duplicate of Bob's.
    const c = await side();
    c.box.name('Carol');
    const { link } = await a.box.invite(false);
    const j = await c.box.join(link);
    await a.box.approve(j.request, {});
    await until(() => c.box.store.pal('alice')?.state === 'approved');
    expect((await push(a, tokenOf(c, 'alice'), [{ type: 'letter', letter: l }])).body.results).toEqual([{ state: 'delivered' }]);
    await until(() => a.placed.filter((p) => p.env.id.endsWith(l.id as string)).length === 2);
    expect(a.placed.map((p) => p.env.id).filter((x) => x.endsWith(l.id as string))).toEqual([`in/bob/${l.id}`, `in/carol/${l.id}`]);
    expect(new Set(a.placed.map((p) => p.inputId)).size).toBe(a.placed.length);
  });

  it('an event whose ack was lost comes again on the next poll and is a duplicate there; a CLI send retried with the same id sends one letter #MB-4 #DL-2', async () => {
    const db = new DatabaseSync(':memory:');
    const dir = tmp();
    // A does not listen: B cannot push to it, A takes its letters by polling B.
    const a = await side({ listen: false }, { db, dir });
    const b = await side();
    b.box.name('Bob');
    a.box.name('Alice');
    const { link } = await b.box.invite(false);
    const j = await a.box.join(link);
    await b.box.approve(j.request, {});
    await until(() => a.box.store.pal('bob')?.state === 'approved');
    await a.stop();
    const id = mintLetterId();
    expect((await b.box.send({ id, to: ['alice'], kind: 'ask', subject: 'Ping', body: 'one' })).letters).toEqual([{ id, to: 'alice', state: 'queued' }]);
    expect((await b.box.send({ id, to: ['alice'], kind: 'ask', subject: 'Ping', body: 'one' })).letters).toEqual([{ id, to: 'alice', state: 'queued' }]);
    expect(b.box.store.outbox('alice', 50).filter((r) => r.event.type === 'letter')).toHaveLength(1);
    // Two polls without an ack: the same event both times.
    const token = tokenOf(a, 'bob');
    const seqs = async () => ((await poll(b, token)).body.events ?? []).filter((e) => e.type === 'letter').map((e) => e.seq);
    const first = await seqs();
    expect(first).toHaveLength(1);
    expect(await seqs()).toEqual(first);
    // A again (its store kept): its poller takes the letter, its store answers the copy that comes again duplicate.
    const a2 = await side({ listen: false }, { db, dir });
    await until(() => a2.placed.some((p) => p.env.id === `in/bob/${id}`));
    await until(() => b.box.store.outbox('alice', 50).every((r) => r.event.type !== 'letter'));
    expect(b.box.store.letter('alice', id, 'out')!.state).not.toBe('queued');
    expect(a2.box.store.letters().filter((x) => x.id === id && x.dir === 'in')).toHaveLength(1);
    expect(a2.placed.filter((p) => p.env.id === `in/bob/${id}`)).toHaveLength(1);
  });
});

describe('placing', () => {
  it('a refused placing leaves the letter received and is tried again until it is placed, once #MB-4', async () => {
    const a = await side();
    const b = await side();
    await paired(a, b);
    a.refuse.next = 3;
    const l = letter();
    await push(a, tokenOf(b, 'alice'), [{ type: 'letter', letter: l }]);
    await until(() => a.refuse.tries >= 1);
    expect(a.box.store.letter('bob', l.id as string, 'in')).toMatchObject({ phase: 'received', state: 'delivered', session: null });
    expect(a.logs.some((m) => m.includes('not placed: refused'))).toBe(true);
    const p = await until(() => placedOf(a, l.id as string));
    expect(a.refuse.tries).toBe(4);
    expect(a.box.store.letter('bob', l.id as string, 'in')).toMatchObject({ phase: 'placed', state: 'answering', session: 'mailbox:bob', inputId: p.inputId });
    // Its turn chooses the reply as usual.
    a.turn('mailbox:bob', [p.inputId], { text: 'Friday.' });
    expect(a.box.store.letter('bob', l.id as string, 'in')!.state).toBe('draft');
  });

  it("a deployment's own rule that takes the letter: placed in that rule's session, its turn's reply chosen; a host rule leaves it to the host; no rule leaves it received #MB-4", async () => {
    const a = await side();
    const b = await side();
    await paired(a, b);
    const token = tokenOf(b, 'alice');
    a.undispatch.on = false;
    const id = (l: Record<string, unknown>) => `in_in/bob/${l.id as string}`;
    const ask = letter();
    a.explained.set(id(ask), { matched: [{ bindingId: 'mine', source: 'config', on: 'dispatch', sessionKey: 'owner-main' }] });
    await push(a, token, [{ type: 'letter', letter: ask }]);
    await until(() => a.box.store.letter('bob', ask.id as string, 'in')?.phase === 'placed');
    expect(a.box.store.letter('bob', ask.id as string, 'in')).toMatchObject({ state: 'answering', session: 'owner-main', inputId: id(ask) });
    a.turn('owner-main', [id(ask)], { text: 'Friday.' });
    expect(a.box.store.letter('bob', ask.id as string, 'in')).toMatchObject({ state: 'draft', draft: { text: 'Friday.' } });

    const held = letter({ thread: 'held' });
    a.explained.set(id(held), { matched: [{ bindingId: 'queue', source: 'config', on: 'host' }] });
    await push(a, token, [{ type: 'letter', letter: held }]);
    await until(() => a.box.store.letter('bob', held.id as string, 'in')?.phase === 'placed');
    expect(a.box.store.letter('bob', held.id as string, 'in')).toMatchObject({ state: 'delivered', session: null });

    const lost = letter({ thread: 'lost' });
    await push(a, token, [{ type: 'letter', letter: lost }]);
    await until(() => a.logs.some((m) => m.includes(`letter ${lost.id as string} from bob was not placed`)));
    expect(a.box.store.letter('bob', lost.id as string, 'in')).toMatchObject({ phase: 'received', state: 'delivered' });
  });
});

describe('who answers a letter turn\'s requests', () => {
  it('with no owner chat: the owners, no route (the request stays open for aio attach), listed by waiting until resolved #MB-1', async () => {
    const a = await side({}, { owners: ['fake:alice'] });
    const b = await side();
    await paired(a, b);
    const l = letter();
    await push(a, tokenOf(b, 'alice'), [{ type: 'letter', letter: l }]);
    const p = await until(() => placedOf(a, l.id as string));
    const ctx = { sessionKey: 'mailbox:bob', turnId: 't1', run: { harness: 'h' }, inputs: [p.input], replyRoute: p.env.replyRoute, deliveries: [] };
    const req = { t: 'request.opened', requestId: 'req_9', kind: 'approval', title: 'run make docs', allowedDecisions: ['allow_once', 'deny'] } as never;
    expect(a.box.resolver(ctx as never, req)).toEqual({ kind: 'human', principals: ['fake:alice'], routes: [] });
    expect(a.box.waiting().items).toEqual([{ type: 'approval', request: 'req_9', session: 'mailbox:bob', pal: 'bob', letter: l.id, summary: 'run make docs' }]);
    // An owner turn is not the mailbox's to answer.
    const owner = { ...p.input, origin: { ...p.input.origin, kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] } } };
    expect(a.box.resolver({ ...ctx, inputs: [owner] } as never, req)).toBeUndefined();
    // With an owner chat, the owner is asked there.
    const c = await side({}, { ownerRoute: { channel: 'lark-bot', account: 'default', conversationId: 'oc_1' } });
    expect(c.box.resolver(ctx as never)).toEqual({ kind: 'human', principals: ['fake:alice'], routes: ['lark-bot:default:oc_1'] });
  });
});
