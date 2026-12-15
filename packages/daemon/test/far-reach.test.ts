import { describe, expect, it } from 'vitest';
import type { FakeTurnScript } from '@agents-io/testkit';
import { FEATURES, LocalClient } from '@agents-io/kernel';
import type { FarCall } from '@agents-io/protocol';
import { cleanups, daemon, until, type World } from './helpers.js';

/*
 * A tell or an ask to `<target>@<link>` reaches a session or a role of a deployment a module links this one to
 * (feature `reach.far`, INVARIANTS RF-25, docs/HOSTS.md §4.57), with a local tell's semantics: wake-on-tell, hops,
 * the pair window and rates, an ask's answer back to the asker. The sender shows there as `<session>@<link>`, with the
 * owner's standing, never as the owner. Two daemons stand for two deployments; the relay between them stands for xm's
 * owner-trusted link (each side names the link back to the other: `company` on home, `home` on company).
 */

async function connectSession(w: World, sessionKey: string): Promise<LocalClient> {
  const { token } = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey, agent: 'default', machineId: null, bid: null });
  const client = await LocalClient.connect(w.config.socketPath, { token });
  cleanups.push(() => client.close());
  return client;
}

type Admitted = { inputId: string; text: string; principal?: string };
const wakes = (w: World, key: string): Admitted[] =>
  w.gw.hub.log
    .read(key, 0)
    .filter((e) => e.body.t === 'input.admitted')
    .map((e) => {
      const b = e.body as { inputId: string; input?: { content: { type: string; text?: string }[]; origin: { principal?: { id: string } | null } } };
      return { inputId: b.inputId, text: (b.input?.content ?? []).map((c) => c.text ?? '').join(''), ...(b.input?.origin.principal ? { principal: b.input.origin.principal.id } : {}) };
    })
    .filter((a) => a.inputId.startsWith('wake:'));
const turnsDone = (w: World, key: string) => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length;

const ok: FakeTurnScript = async (t) => {
  t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
};

/** Two deployments joined by a link each side names after the other; `sent` is every call that crossed. */
async function linked() {
  const company = await daemon({ script: ok });
  const home = await daemon({ script: ok });
  const sent: { from: 'company' | 'home'; link: string; call: FarCall }[] = [];
  company.gw.listen.setFarRelay({
    send: async (link, call) => {
      sent.push({ from: 'company', link, call });
      if (link !== 'home') return { ok: false, code: 'unavailable', message: `link "${link}" is not connected` };
      return home.gw.listen.receiveFar('company', call);
    },
  });
  home.gw.listen.setFarRelay({
    send: async (link, call) => {
      sent.push({ from: 'home', link, call });
      if (link !== 'company') return { ok: false, code: 'unavailable', message: `link "${link}" is not connected` };
      return company.gw.listen.receiveFar('home', call);
    },
  });
  return { company, home, sent };
}

describe('a tell or an ask to <target>@<link> reaches another deployment (reach.far) #RF-25', () => {
  it('an urgent tell reaches a far role on the owner\'s behalf and the far session can send back #RF-25', async () => {
    expect(FEATURES).toContain('reach.far');
    const { company, home, sent } = await linked();
    const co = await company.client();
    await co.createSession({ sessionKey: 's:assistant:lead' });
    await co.setSessionRole('s:assistant:lead', 'company lead');
    const ho = await home.client();
    await ho.createSession({ sessionKey: 's:xm' });
    await ho.setSessionRole('s:xm', 'project lead');

    // Each was woken with its role's card first.
    await until(() => turnsDone(home, 's:xm') === 1 && turnsDone(company, 's:assistant:lead') === 1);
    const lead = await connectSession(company, 's:assistant:lead');
    const told = await lead.tell({ target: 'role:project lead@home', line: 'handover for the home deployment', urgent: true, topic: 'project-1', body: 'see handoffs:company.md@abc' });
    expect(told).toMatchObject({ delivery: 'delivered', channel: 'input', role: 'project lead', to: 's:xm@home' });
    expect(sent[0]).toMatchObject({ from: 'company', link: 'home', call: { kind: 'tell', urgent: true, topic: 'project-1', target: 'role:project lead', from: 's:assistant:lead' } });
    await until(() => turnsDone(home, 's:xm') === 2);
    const wake = wakes(home, 's:xm').at(-1);
    expect(wake!.text).toContain('from=s:assistant:lead@company: handover for the home deployment');
    expect(wake!.text).toContain('see handoffs:company.md@abc');
    expect(wake!.text).not.toContain('aio tell');
    expect(wake!.text).toContain('urgent topic=project-1');
    // Owner standing (the link trusts the other side's owner), but the sender is the far session, never the owner.
    expect(wake!.principal).toBe('me');
    const item = home.gw.listen.manager.db.prepare("SELECT from_id AS fromId FROM listen_items WHERE target = 's:xm' AND summary = 'handover for the home deployment'").get() as { fromId: string };
    expect(item.fromId).toBe('s:assistant:lead@company');

    // The qualified sender is a valid target for an independent notice.
    const xm = await connectSession(home, 's:xm');
    expect(await xm.tell({ target: 's:assistant:lead@company', line: 'taken over', urgent: true })).toMatchObject({ delivery: 'delivered' });
    await until(() => turnsDone(company, 's:assistant:lead') === 2);
    expect(wakes(company, 's:assistant:lead').at(-1)!.text).toContain('from=s:xm@home: taken over');
  });

  it('an ask to a far session: the asked session is woken and its turn comes back to the asker as its answer #RF-25', async () => {
    const { company, home, sent } = await linked();
    await (await company.client()).createSession({ sessionKey: 's:asker' });
    await (await home.client()).createSession({ sessionKey: 's:expert' });
    const asker = await connectSession(company, 's:asker');

    const asked = await asker.ask({ target: 's:expert@home', topic: 'project-1', line: 'is the migration safe?', waiter: { session: 's:asker' }, timeoutMs: 30_000 });
    expect(asked).toMatchObject({ delivery: 'delivered', channel: 'input', requestId: expect.stringMatching(/^ask_/) });
    expect((asked as { waitId?: string }).waitId).toBeUndefined();
    await until(() => turnsDone(home, 's:expert') === 1);
    expect(wakes(home, 's:expert')[0]!.text).toContain('[REQUEST (ask, expect=reply');
    expect(wakes(home, 's:expert')[0]!.text).toContain('from=s:asker@company');
    // The expert's turn is the answer: back through the link, a session event for the idle asker.
    await until(() => turnsDone(company, 's:asker') === 1);
    expect(wakes(company, 's:asker')[0]!.text).toMatch(/NOTICE \(session, expect=none\)\] from=s:expert@home/);
    expect(wakes(company, 's:asker')[0]!.text).toContain(asked.requestId);
    expect(wakes(company, 's:asker')[0]!.text).toContain('topic=project-1');
    expect(wakes(home, 's:expert')[0]!.text).toContain('topic=project-1');
    expect(sent.find((s) => s.call.kind === 'ask')?.call).toMatchObject({ requestId: asked.requestId, timeoutMs: 30_000 });
    expect(sent.find((s) => s.call.kind === 'answer')).toMatchObject({ from: 'home', link: 'company', call: { target: 's:asker', from: 's:expert', event: 'turn', requestId: asked.requestId } });
  });

  it('carries full tells, questions and explicit replies over the link with compact receipts #RF-25 #RF-16', async () => {
    const { company, home, sent } = await linked();
    const from = 's:author';
    const to = 's:reviewer';
    for (const [world, sessionKey] of [[company, from], [home, to]] as const) {
      const owner = await world.client();
      await owner.createSession({ sessionKey });
      await owner.listenHold({ target: sessionKey, hold: true });
    }
    const writer = await connectSession(company, from);
    const reviewer = await connectSession(home, to);
    const target = to + '@home';
    const details = 'Section checked.\n'.repeat(500) + 'Last entry: 杭州 🛶\n';
    const notice = await writer.tell({ target, topic: 'Flow:42', line: 'New report', body: 'Notice\n' + details });
    const ask = await writer.ask({ target, topic: 'Flow:42', line: 'Ready?', body: 'Question\n' + details, waiter: { session: from } });
    expect(wakes(home, to)).toEqual([]);
    const pending = await (await home.client()).itemsList({ topic: 'Flow:42', kind: 'tell', sessionKey: to });
    expect(pending.items).toMatchObject([{ id: 'li:' + notice.itemId, hasBody: true }]);
    expect(pending.items[0]).not.toHaveProperty('body');
    const [tell, question] = (await reviewer.listenNext({ target: to, once: true })).items;
    expect(tell).toMatchObject({ kind: 'tell', bodyRef: 'li:' + notice.itemId });
    expect(question).toMatchObject({ kind: 'ask', requestId: ask.requestId, bodyRef: 'li:' + ask.itemId });
    await reviewer.tell({ target: question!.replyTo!, topic: 'forged', line: 'Approved', body: 'Reply\n' + details, clientId: 'review' });
    const [answer] = (await writer.listenNext({ target: from, once: true, kinds: ['session'] })).items;
    expect(answer).toMatchObject({ child: to + '@home', requestId: ask.requestId, summary: 'Approved', bodyRef: 'li:' + answer!.id });
    expect(sent.map(({ call }) => call.kind)).toEqual(['tell', 'ask', 'answer']);
    expect(sent.map(({ call }) => call.topic)).toEqual(['Flow:42', 'Flow:42', 'Flow:42']);
    for (const client of [writer, reviewer]) {
      const topic = 'Flow:42';
      const all = (await client.itemsList({ topic })).items;
      expect(all.map(r => r.kind).sort()).toEqual(['ask', 'notice', 'tell']);
      expect(all.every(r => r.hasBody && !('body' in r))).toBe(true);
      expect((await client.itemsList({ topic: 'Flow:4' })).items).toEqual([]);
      const originalId = all.find(r => r.id.startsWith('li:sent_'))!.id;
      expect((await client.itemsList({ originalId, topic: 'flow:42' })).items).toEqual([]);
      expect((await client.itemsList({ originalId, topic })).items[0]?.body).toContain(details);
      expect((await client.itemsList({ askId: ask.requestId, topic: 'forged' })).items).toEqual([]);
      const rows = (await client.itemsList({ askId: ask.requestId, topic })).items;
      expect(rows.map((r) => r.code).sort()).toEqual(['answer', 'ask']);
      expect(rows.map((r) => r.topic)).toEqual(['Flow:42', 'Flow:42']);
    }
    for (const [i, item] of [tell!, question!, answer!].entries()) {
      const original = ['Notice', 'Question', 'Reply'][i] + '\n' + details;
      expect(sent[i]!.call.body).toBe(original);
      expect(item).not.toHaveProperty('body');
      const db = (i === 2 ? company : home).gw.listen.manager.db;
      expect(db.prepare('SELECT body FROM listen_items WHERE id = ?').get(item.id)?.body).toBe(original);
    }
    expect(wakes(company, from)).toEqual([]);
    const receive = (call: FarCall) => company.gw.listen.receiveFar('home', call);
    expect(await receive({ kind: 'answer', target: from, from: to, event: 'turn', clientId: 'unbound', line: 'reply', body: details }))
      .toMatchObject({ ok: false, code: 'bad_request' });
    for (const { call } of sent) {
      for (const topic of [' ', 'x'.repeat(257), 'bad\nline', 'bad\x1b', 17]) {
        expect(await receive({ ...call, topic } as FarCall)).toMatchObject({ ok: false, code: 'bad_request' });
      }
      expect(await receive({ ...call, body: 42 } as unknown as FarCall)).toMatchObject({ ok: false, code: 'bad_request' });
    }
  });

  it('the loop guard holds across: hops past the limit are refused on either side; the pair window counts the far address #RF-25', async () => {
    const { company, home } = await linked();
    await (await company.client()).createSession({ sessionKey: 's:a' });
    await (await home.client()).createSession({ sessionKey: 's:b' });
    const a = await connectSession(company, 's:a');
    const max = company.gw.listen.manager.limits.maxHops;
    await expect(a.tell({ target: 's:b@home', line: 'too deep', hop: max + 1 })).rejects.toMatchObject({ code: 'loop_guard' });
    // A far side that sent one anyway is refused there.
    expect(await home.gw.listen.receiveFar('company', { kind: 'tell', target: 's:b', from: 's:a', line: 'x', hop: max + 1 })).toMatchObject({ ok: false, code: 'loop_guard' });
    // The sender's pair window and rates count what it sends there, as for a local target.
    const { pairCount, perMinute } = company.gw.listen.manager.limits;
    const cap = Math.min(pairCount, perMinute);
    for (let i = 0; i < cap; i++) await a.tell({ target: 's:b@home', line: `n${i}`, hop: 0 });
    await expect(a.tell({ target: 's:b@home', line: 'one more', hop: 0 })).rejects.toMatchObject({ code: pairCount <= perMinute ? 'loop_guard' : 'rate_limited' });
  });

  it('who may send, and what a far call reaches: an agent session only, never as the owner; no chaining; no letter to the owner; a local name wins #RF-25', async () => {
    const { company, home, sent } = await linked();
    const co = await company.client();
    await co.createSession({ sessionKey: 's:a' });
    await (await home.client()).createSession({ sessionKey: 's:b' });
    // The owner's own connection is no session to show there.
    await expect(co.tell({ target: 's:b@home', line: 'from the owner' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(co.tell({ target: 's:b@home', line: 'as a', from: 's:a' })).rejects.toMatchObject({ code: 'forbidden' });
    // A link that is not there is said so.
    const a = await connectSession(company, 's:a');
    await expect(a.tell({ target: 's:b@nowhere', line: 'x' })).rejects.toMatchObject({ code: 'unavailable' });
    // Links do not chain: a far call to a name that is not here is unknown, never sent on.
    const before = sent.length;
    expect(await home.gw.listen.receiveFar('company', { kind: 'tell', target: 's:c@elsewhere', from: 's:a', line: 'x' })).toMatchObject({ ok: true, value: { delivery: 'unknown_recipient' } });
    expect(sent.length).toBe(before);
    expect(await home.gw.listen.receiveFar('company', { kind: 'tell', target: 'owner', from: 's:a', line: 'x' })).toMatchObject({ ok: false, code: 'forbidden' });
    // A link's name has no @: what follows the last @ of `s:b@x@y` is the link "y"; a far side never takes one with it.
    expect(await home.gw.listen.receiveFar('a@b', { kind: 'tell', target: 's:b', from: 's:a', line: 'x' })).toMatchObject({ ok: false, code: 'bad_request' });
    // An answer is counted as any item from there: past the rates it is refused, retryably.
    const answers = [];
    for (let i = 0; i < 12; i++) answers.push(await home.gw.listen.receiveFar('company', { kind: 'answer', target: 's:b', from: 's:x', event: 'turn', line: `a${i}`, clientId: `w${i}` }));
    expect(answers.at(-1)).toMatchObject({ ok: false, retryable: true });
    // A session whose own name has an @ in it stays local.
    await co.createSession({ sessionKey: 's:local@home' });
    expect(await a.tell({ target: 's:local@home', line: 'here' })).toMatchObject({ delivery: 'queued', reason: 'quiet' });
    expect(sent.length).toBe(before);
    // Without a relay (no module links deployments) the name is a local one, unknown here.
    const lone = await daemon({ script: ok });
    await (await lone.client()).createSession({ sessionKey: 's:z' });
    const z = await connectSession(lone, 's:z');
    expect(await z.tell({ target: 's:b@home', line: 'x' })).toMatchObject({ delivery: 'unknown_recipient' });
  });

  it('a session that does not act for the owner (an agent-owner tenant, TN-7) may not reach another deployment #RF-25', async () => {
    const tenant = await daemon({ script: ok, raw: { policy: { owners: ['fake:alice'], agentOwner: true } } });
    const calls: FarCall[] = [];
    tenant.gw.listen.setFarRelay({ send: async (_link, call) => (calls.push(call), { ok: true, value: { delivery: 'delivered' } }) });
    await (await tenant.client()).createSession({ sessionKey: 's:t' });
    const t = await connectSession(tenant, 's:t');
    await expect(t.tell({ target: 's:b@home', line: 'x' })).rejects.toMatchObject({ code: 'forbidden', message: expect.stringMatching(/does not act for the owner/) });
    await expect(t.ask({ target: 's:b@home', line: 'x', waiter: { session: 's:t' } })).rejects.toMatchObject({ code: 'forbidden' });
    expect(calls).toEqual([]);
  });

  it('a tell to a role nobody holds there is held for the role; an ask is unknown_recipient #RF-25', async () => {
    const { company, home, sent } = await linked();
    await (await company.client()).createSession({ sessionKey: 's:a' });
    const a = await connectSession(company, 's:a');
    expect(await a.tell({ target: 'role:nobody@home', line: 'later', topic: 'flow-2', urgent: false, body: 'the full notice' })).toMatchObject({ delivery: 'queued', role: 'nobody' });
    expect(await a.ask({ target: 'role:nobody@home', line: 'now?', waiter: { session: 's:a' } })).toMatchObject({ delivery: 'unknown_recipient', role: 'nobody' });
    expect(sent[0]!.call).toMatchObject({ kind: 'tell', topic: 'flow-2', urgent: false });
    const owner = await home.client();
    await owner.createSession({ sessionKey: 's:b' });
    await owner.setSessionRole('s:b', 'nobody');
    await until(() => turnsDone(home, 's:b') === 1);
    expect(wakes(home, 's:b')[0]!.text).not.toContain('later');
    const next = await a.tell({ target: 's:b@home', line: 'more', topic: 'flow-2' });
    expect(next).toMatchObject({ delivery: 'queued', reason: 'quiet' });
    expect(wakes(home, 's:b')).toHaveLength(1);
    const b = await connectSession(home, 's:b');
    expect((await b.listenNext({ kinds: ['tell'] })).items).toMatchObject([
      { from: 's:a@company', topic: 'flow-2', urgent: false, summary: 'later', body: 'the full notice' },
      { from: 's:a@company', topic: 'flow-2', id: next.itemId, summary: 'more' },
    ]);
  });
});
