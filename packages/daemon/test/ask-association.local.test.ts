import { expect, it, vi } from 'vitest';
import type { Body, FarCall, IoItemRecord } from '@agents-io/protocol';
import { LocalClient } from '@agents-io/kernel';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, until, type World } from './helpers.js';

async function asSession(w: World, sessionKey: string): Promise<LocalClient> {
  const { token } = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey, agent: 'default', machineId: null, bid: null });
  const client = await LocalClient.connect(w.config.socketPath, { token });
  cleanups.push(() => client.close());
  return client;
}

const inputs = (w: World, target: string) =>
  w.gw.hub.log.read(target, 0).flatMap((e) => e.body.t === 'input.admitted' && e.body.input ? [JSON.stringify(e.body.input.content)] : []);
const done = (w: World, target: string) => w.gw.hub.log.read(target, 0).filter((e) => e.body.t === 'turn.completed').length;
const report = (label: string) => 'Detailed report\n' + `${label} — verified each section.\n`.repeat(320) + 'Final entry: 東京 🗼\n';
const stored = (w: World, id: string) => w.gw.listen.manager.db.prepare('SELECT body FROM listen_items WHERE id = ?').get(id)?.body;

it('does not forward the previous turn to a new asker when a busy recipient answers later', async () => {
  const answer = report('actual project answer');
  let release!: () => void;
  const busy = new Promise<void>((r) => { release = r; });
  const w = await daemon({ script: async (t) => {
    const old = t.inputs.some((i) => i.content.some((c) => c.type === 'text' && c.text === 'unrelated work'));
    if (old) await busy;
    t.emit({ t: 'text.snapshot', text: old ? 'unrelated old answer' : answer, final: true }, { audience: 'answer' });
  } });
  const admin = await w.client();
  const target = 's:busy';
  const from = 's:asker';
  await admin.createSession({ sessionKey: from });
  await admin.input(target, 'unrelated work');
  await until(() => !!w.gw.hub.snapshot(target).turn);
  const caller = await asSession(w, from);
  try {
    expect(await caller.ask({ target, line: 'new question', waiter: { session: from } })).toMatchObject({ delivery: 'delivered' });
  } finally {
    release();
  }
  await until(() => done(w, target) === 2 && done(w, from) >= 1);
  expect(inputs(w, from)).toHaveLength(1);
  expect(inputs(w, from)[0]).not.toContain('unrelated old answer');
  expect(inputs(w, from)[0]).toContain('actual project answer');
  const [row] = w.gw.listen.manager.db.prepare("SELECT id, body FROM listen_items WHERE target = ? AND kind = 'session'").all(from);
  expect(row?.body).toBe(answer);
  expect(inputs(w, from)[0]).toContain(`aio items --original li:${row!.id}`);
  expect(inputs(w, from)[0]!.match(/aio items --original/g)).toHaveLength(1);
  expect(inputs(w, from)[0]!.length).toBeLessThan(1000);
  expect(inputs(w, from)[0]).not.toContain('Detailed report');
  const [receipt] = (await caller.listenNext({ target: from, item: 'li:' + row!.id })).items;
  expect(receipt).toMatchObject({ id: row!.id, bodyRef: 'li:' + row!.id, child: target });
  expect(receipt).not.toHaveProperty('body');
});

const answers = async (client: LocalClient, target: string) =>
  (await client.listenNext({ target, kinds: ['session'], waitMs: 0, once: true })).items;

it('keeps local reports quiet across restart and points a batched wake to each original under the current budget', async () => {
  const from = 's:writer';
  const target = 's:reader';
  const first = await daemon();
  const admin = await first.client();
  for (const sessionKey of [from, target]) await admin.createSession({ sessionKey });
  const writer = await asSession(first, from);
  const body = report('local results');
  const short = 'Updated schedule for 東京 📆';
  const a = await writer.tell({ target, line: 'Results', body });
  const b = await writer.tell({ target, line: 'Schedule', body: short });
  expect(inputs(first, target)).toEqual([]);
  await first.stop();

  const next = await daemon({ dir: first.dir, raw: { policy: { owners: ['fake:alice'], reach: { bodyMaxChars: 8 } } } });
  const reader = await asSession(next, target);
  const originalId = 'li:' + b.itemId;
  expect((await reader.itemsList({ originalId })).items).toMatchObject([{ id: originalId, body: short }]);
  expect(next.gw.listen.manager.pendingCount(target)).toBe(2);
  expect(inputs(next, target)).toEqual([]);
  await reader.listenAdd({ target, channel: { via: 'input' }, kinds: ['tell'] });
  await next.gw.listen.idle();
  const wakes = inputs(next, target);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain(`aio items --original li:${a.itemId}`);
  expect(wakes[0]).toContain(`aio items --original ${originalId}`);
  expect(wakes[0]!.match(/aio items --original/g)).toHaveLength(2);
  expect(wakes[0]).not.toContain(short);
  expect(wakes[0]!.length).toBeLessThan(1000);
  expect(stored(next, a.itemId!)).toBe(body);
  expect(next.gw.listen.manager.pendingCount(target)).toBe(0);
});

it('keeps a held ask through unrelated work, retries, restart and pull until the actual recipient replies', async () => {
  const from = 's:caller';
  const target = 's:recipient';
  const other = 's:other';
  const first = await daemon();
  const admin = await first.client();
  for (const sessionKey of [from, target, other]) {
    await admin.createSession({ sessionKey });
    await admin.listenHold({ target: sessionKey, hold: true });
  }
  const caller = await asSession(first, from);
  const q = { target, waiter: { session: from }, line: 'Which color?', topic: 'Flow:Build', clientId: 'project-1' };
  const [ask, retry] = await Promise.all([caller.ask(q), caller.ask(q)]);
  expect(ask).toMatchObject({ delivery: 'queued', reason: 'held_for_pull' });
  const ids = { requestId: ask.requestId, itemId: ask.itemId, waitId: ask.waitId };
  expect(retry).toMatchObject(ids);
  expect(first.gw.listen.manager.pendingCount(target)).toBe(1);
  expect(first.gw.resolveSessionUpstream(target)).not.toMatchObject({ kind: 'agent', sessionKey: from });
  expect(first.gw.hasNonOwnerWaiter(target)).toBe(false);
  const reply = `reply:${ask.itemId}`;
  const recipient = await asSession(first, target);
  await expect(recipient.tell({ target: reply, line: 'too early' })).rejects.toMatchObject({ code: 'forbidden' });
  await admin.input(target, 'unrelated before pull');
  await until(() => done(first, target) === 1);
  await first.gw.waits.dispatcher.idle();
  expect(await answers(admin, from)).toEqual([]);
  expect(first.gw.waits.dispatcher.list({ child: target, state: 'active' })).toMatchObject([
    { id: ask.waitId, until: { inputId: `wake:${ask.itemId}` }, ask: { requestId: ask.requestId, topic: q.topic } },
  ]);
  await first.stop();

  const next = await daemon({ dir: first.dir });
  const owner = await next.client();
  const sender = await asSession(next, from);
  const reader = await asSession(next, target);
  const stranger = await asSession(next, other);
  expect(await sender.ask({ ...q, topic: 'changed' })).toMatchObject(ids);
  expect((await reader.listenNext({ target, topic: q.topic, once: true })).items).toEqual([]);
  const receipt = (await reader.listenNext({ item: ask.itemId! })).items;
  expect(receipt).toMatchObject([{ id: ask.itemId, requestId: ask.requestId, replyTo: reply, topic: q.topic, clientId: q.clientId, summary: q.line }]);
  await owner.input(target, 'unrelated after pull');
  await until(() => done(next, target) === 2);
  await next.gw.waits.dispatcher.idle();
  expect(await answers(owner, from)).toEqual([]);
  await expect(stranger.tell({ target: reply, line: 'wrong recipient' })).rejects.toMatchObject({ code: 'forbidden' });
  const body = 'report\n' + '一二三四'.repeat(1022);
  const message = { target: reply, topic: 'forged', line: 'blue', body, clientId: 'reply-1' };
  for (let i = 0; i < 2; i++) expect(await reader.tell(message)).toMatchObject({ delivery: 'delivered' });
  await expect(reader.tell({ target: reply, line: 'second answer' })).rejects.toMatchObject({ code: 'bad_state' });
  expect(await sender.ask({ ...q, topic: 'changed' })).toMatchObject(ids);
  const askId = ask.requestId!;
  const thread = await sender.itemsList({ askId });
  expect(thread.items.map((i) => i.topic)).toEqual([q.topic, q.topic]);
  expect(thread.items).toContainEqual(expect.objectContaining({ id: 'li:' + ask.itemId, requestId: askId, kind: 'ask' }));
  const answer = thread.items.find((item) => item.code === 'answer')!;
  expect(answer).toMatchObject({ requestId: askId, kind: 'notice', hasBody: true, sessionKey: from, summary: 'blue' });
  expect(answer).not.toHaveProperty('body');
  const originalId = answer.id;
  expect((await sender.itemsList({ originalId })).items).toMatchObject([{ body }]);
  expect((await reader.itemsList({ originalId })).items).toMatchObject([{ body }]);
  await expect(stranger.itemsList({ originalId, sessionKey: from })).rejects.toMatchObject({ code: 'forbidden' });
  expect((await stranger.itemsList({ originalId })).items).toEqual([]);
  expect((await stranger.itemsList({ askId })).items).toEqual([]);
  expect((await sender.itemsList({ askId, kind: 'notice' })).items).toEqual([answer]);
  expect((await sender.itemsList({ askId, kind: 'tell' })).items).toEqual([]);
  expect((await sender.itemsList({ askId, topic: q.topic })).items).toEqual(thread.items);
  expect((await reader.itemsList({ askId, topic: 'Flow:build' })).items).toEqual([]);
  expect((await stranger.itemsList({ topic: q.topic })).items).toEqual([]);
  expect((await stranger.itemsList({ topic: q.topic, originalId })).items).toEqual([]);
  await expect(stranger.itemsList({ topic: q.topic, sessionKey: from })).rejects.toMatchObject({ code: 'forbidden' });
  expect((await reader.itemsList({ originalId, topic: 'forged' })).items).toEqual([]);
  expect((await reader.itemsList({ originalId, topic: q.topic })).items).toMatchObject([{ body }]);
  const args = ['items', '--socket', next.config.socketPath, '--request', askId, '--topic'];
  expect(JSON.parse((await cli([...args, 'Flow', '--json'])).out).items).toEqual([]);
  const history = await cli([...args, q.topic]);
  expect(history.code).toBe(0);
  expect(history.out).toContain('request=' + askId);
  expect(history.out.match(/topic=Flow:Build/g)).toHaveLength(2);
  expect(history.out).toContain(originalId);
  expect(history.out).not.toContain('report');
  expect(await answers(owner, from)).toMatchObject([
    { child: target, event: 'turn', requestId: askId, summary: 'blue', body },
  ]);
  expect((await sender.itemsList({ originalId })).items).toMatchObject([{ body, destinations: [{ mode: 'pull' }] }]);
  expect(await answers(owner, other)).toEqual([]);
  expect(next.gw.waits.dispatcher.registry.pendingAskDeliveries()).toEqual([]);
});

it('isolates simultaneous askers at an input listener even with the same clientId and a busy lane', async () => {
  const target = 's:expert';
  const { promise, resolve } = Promise.withResolvers<void>();
  const turns: string[][] = [];
  const w = await daemon({ script: async (t) => {
    const lines = t.inputs.map((i) => i.content.map((c) => c.type === 'text' ? c.text : '').join(' '));
    turns.push(lines);
    if (lines.includes('first job')) await promise;
    const answer = lines.join(' ').includes('question A') ? 'answer A' : lines.join(' ').includes('question B') ? 'answer B' : 'earlier job';
    t.emit({ t: 'text.snapshot', text: answer, final: true }, { audience: 'answer' });
  } });
  const owner = await w.client();
  for (const sessionKey of [target, 's:a', 's:b']) await owner.createSession({ sessionKey });
  for (const sender of ['s:a', 's:b']) await owner.listenHold({ target: sender, hold: true });
  await owner.listenAdd({ target, kinds: ['ask'], channel: { via: 'input' } });
  await owner.input(target, 'first job');
  await until(() => turns.length === 1);
  const a = await asSession(w, 's:a');
  const b = await asSession(w, 's:b');
  const [qa, qb] = await Promise.all([
    a.ask({ target, waiter: { session: 's:a' }, line: 'question A', topic: 'Flow:A', body: report('question A'), clientId: 'same' }),
    b.ask({ target, waiter: { session: 's:b' }, line: 'question B', clientId: 'same' }),
  ]).finally(resolve);
  expect(qa.requestId).not.toBe(qb.requestId);
  expect(qa.waitId).not.toBe(qb.waitId);
  await until(() => done(w, target) === 3);
  await w.gw.waits.dispatcher.idle();
  expect(turns.map((items) => items.length)).toEqual([1, 1, 1]);
  const question = turns.flat().find((line) => line.includes('question A'))!;
  expect(question).toContain(`aio items --original li:${qa.itemId}`);
  expect(question).toContain(`aio tell reply:${qa.itemId}`);
  expect(question.length).toBeLessThan(1000);
  expect(stored(w, qa.itemId!)).toBe(report('question A'));
  for (const [sender, q, own, other] of [['s:a', qa, 'A', 'B'], ['s:b', qb, 'B', 'A']] as const) {
    const replies = await answers(owner, sender);
    expect(replies).toMatchObject([{ event: 'turn', requestId: q.requestId, summary: expect.stringContaining(`answer ${own}`) }]);
    expect(replies[0]!.topic).toBe(own === 'A' ? 'Flow:A' : undefined);
    expect(replies[0]!.summary).not.toContain(`answer ${other}`);
    expect(replies[0]!.summary).not.toContain('earlier job');
  }
});

it('moves the pending item and wait with a role, preserving the asker across retry and old-holder activity', async () => {
  const w = await daemon();
  const owner = await w.client();
  const [from, old, next] = ['s:coordinator', 's:first', 's:successor'] as const;
  for (const sessionKey of [from, old, next]) {
    await owner.createSession({ sessionKey });
    await owner.listenHold({ target: sessionKey, hold: true });
  }
  await owner.setSessionRole(old, 'reviewer');
  const caller = await asSession(w, from);
  const q = { target: 'role:reviewer', waiter: { session: from }, topic: 'review', line: 'Review change', body: report('request'), clientId: 'review-1' };
  const ask = await caller.ask(q);
  expect(ask).toMatchObject({ delivery: 'queued', to: old });
  await owner.roleHandover({ role: 'reviewer', to: next });
  expect(await caller.ask({ ...q, topic: 'different' })).toMatchObject({ itemId: ask.itemId, requestId: ask.requestId, waitId: ask.waitId, to: next });
  expect(w.gw.waits.dispatcher.registry.get(ask.waitId!)).toMatchObject({ child: { sessionKey: next }, state: 'active' });
  expect((await owner.dispatched({ by: from })).dispatches).toMatchObject([{ target: { sessionKey: next }, waitId: ask.waitId }]);
  await owner.input(old, 'another job');
  await until(() => done(w, old) === 1);
  expect(await answers(owner, from)).toEqual([]);
  expect(await owner.listenSummary({ target: next })).not.toHaveProperty('answerDue');
  const [receipt] = (await owner.listenNext({ target: next, kinds: ['ask'], once: true })).items;
  expect(receipt).toMatchObject({ id: ask.itemId, requestId: ask.requestId, bodyRef: 'li:' + ask.itemId });
  expect(receipt).not.toHaveProperty('body');
  expect(stored(w, ask.itemId!)).toBe(q.body);
  expect(await owner.listenSummary({ target: old })).not.toHaveProperty('answerDue');
  expect((await owner.listenSummary({ target: next })).answerDue?.items).toMatchObject([{ id: ask.itemId }]);
  const previous = await asSession(w, old);
  await expect(previous.tell({ target: receipt!.replyTo!, line: 'wrong' })).rejects.toMatchObject({ code: 'forbidden' });
  const reviewer = await asSession(w, next);
  const reply = { target: receipt!.replyTo!, line: 'reviewed', body: report('review') };
  await reviewer.tell(reply);
  await reviewer.tell(reply);
  await expect(reviewer.tell({ ...reply, body: reply.body + 'changed tail' })).rejects.toMatchObject({ code: 'bad_state' });
  expect((await owner.dispatched({ by: from })).dispatches).toMatchObject([{ state: 'completed' }]);
  expect(w.gw.listen.manager.pendingCount(from)).toBe(1);
  await w.stop();

  const restarted = await daemon({ dir: w.dir });
  const sender = await asSession(restarted, from);
  const [answer] = (await sender.listenNext({ target: from, kinds: ['session'], child: next, waitId: ask.waitId, once: true })).items;
  expect(answer).toMatchObject({ requestId: ask.requestId, topic: q.topic, child: next, summary: 'reviewed', bodyRef: 'li:' + answer!.id });
  expect(answer).not.toHaveProperty('body');
  expect(stored(restarted, answer!.id)).toBe(reply.body);
  expect((await sender.listenNext({ target: from, item: answer!.bodyRef })).items).toEqual([answer]);
  expect(await answers(sender, from)).toEqual([]);
});

it('expires a held question without borrowing a turn, status, or text from the child', async () => {
  const w = await daemon({ script: async (t) => {
    t.emit({ t: 'text.snapshot', text: 'unrelated answer', final: true }, { audience: 'answer' });
  } });
  const owner = await w.client();
  const from = 's:waiting';
  const target = 's:held';
  for (const sessionKey of [from, target]) {
    await owner.createSession({ sessionKey });
    await owner.listenHold({ target: sessionKey, hold: true });
  }
  const caller = await asSession(w, from);
  const ask = await caller.ask({ target, topic: 'timed', line: 'time limited', waiter: { session: from }, timeoutMs: 1000 });
  await owner.input(target, 'unrelated');
  await until(() => done(w, target) === 1);
  expect(w.gw.listen.manager.pendingCount(from)).toBe(0);
  await until(() => w.gw.waits.dispatcher.registry.get(ask.waitId!)?.state === 'done');
  const result = await answers(owner, from);
  expect(result).toMatchObject([{ event: 'failed', topic: 'timed', requestId: ask.requestId, summary: expect.stringContaining('ask_timeout') }]);
  expect(JSON.stringify(result)).not.toContain('unrelated');
  expect(w.gw.listen.manager.pendingCount(target)).toBe(0);
  expect((await owner.dispatched({ by: from })).dispatches).toMatchObject([{ state: 'timeout' }]);
});

it('returns a linked answer only over its original link, retrying the same claim after restart', async () => {
  const body = report('linked answer');
  const { promise, resolve } = Promise.withResolvers<void>();
  const w = await daemon({ script: async (t) => {
    const old = t.inputs.some((i) => i.content.some((c) => c.type === 'text' && c.text === 'unrelated'));
    if (old) await promise;
    t.emit({ t: 'text.snapshot', text: old ? 'old answer' : body, final: true }, { audience: 'answer' });
  } });
  const owner = await w.client();
  const target = 's:worker';
  const shadow = 's:asker@peer';
  await owner.createSession({ sessionKey: shadow });
  await owner.listenHold({ target: shadow, hold: true });
  await owner.input(target, 'unrelated');
  await until(() => !!w.gw.hub.snapshot(target).turn);
  const sent: { link: string; call: FarCall }[] = [];
  w.gw.listen.setFarRelay({ send: async (link, call) => {
    sent.push({ link, call });
    return { ok: false, code: 'unavailable', message: 'retry', retryable: true };
  } });
  const call = { kind: 'ask' as const, target, from: 's:asker', requestId: 'ask_0102030405060708090a0b0c0d0e0f10', line: 'linked question', topic: 'build', body: 'do not send to a local alias' };
  const first = await w.gw.listen.receiveFar('peer', call).finally(resolve);
  expect(first).toMatchObject({ ok: true, value: { delivery: 'delivered', requestId: call.requestId } });
  await until(() => sent.length === 1);
  expect(sent).toMatchObject([{ link: 'peer', call: { kind: 'answer', requestId: call.requestId, clientId: expect.any(String), target: call.from, line: expect.stringContaining('linked answer') } }]);
  expect(JSON.stringify(sent)).not.toContain('old answer');
  expect(await answers(owner, shadow)).toEqual([]);
  expect(w.gw.waits.dispatcher.registry.pendingAskDeliveries()).toHaveLength(1);
  await w.stop();

  const next = await daemon({ dir: w.dir });
  next.gw.listen.setFarRelay({ send: async (link, answer) => {
    sent.push({ link, call: answer });
    return { ok: true, value: { delivery: 'queued' } };
  } });
  const again = await next.gw.listen.receiveFar('peer', call);
  expect(again).toMatchObject({ ok: true, value: { requestId: call.requestId, itemId: first.ok && first.value.itemId, waitId: first.ok && first.value.waitId } });
  await until(() => sent.length === 2, 4000);
  expect(sent[1]).toEqual(sent[0]);
  expect(next.gw.waits.dispatcher.registry.pendingAskDeliveries()).toEqual([]);
  expect(inputs(next, target)).toHaveLength(2);
  expect(await answers(await next.client(), shadow)).toEqual([]);
  const linked = (await (await next.client()).itemsList({ askId: call.requestId })).items;
  expect(linked).toHaveLength(2);
  expect(linked.find((r) => r.kind === 'notice')).toMatchObject({ code: 'answer', destinations: [{ remote: true }] });
  expect(linked.map(item => item.topic)).toEqual([call.topic, call.topic]);
  const local = await asSession(next, shadow);
  expect((await local.itemsList({ topic: call.topic })).items).toEqual([]);
  expect((await local.itemsList({ askId: call.requestId })).items).toEqual([]);
  expect((await local.itemsList({ originalId: linked.find((r) => r.kind === 'ask')!.id })).items).toEqual([]);
  expect(sent[1]!.call).toMatchObject({ body });
  expect(sent[1]!.call.line.length).toBeLessThan(300);
});

it('deduplicates a linked answer retried after its original inbox moves with a role', async () => {
  const w = await daemon();
  const owner = await w.client();
  const [old, next] = ['s:coordinator', 's:replacement'] as const;
  for (const sessionKey of [old, next]) {
    await owner.createSession({ sessionKey });
    await owner.listenHold({ target: sessionKey, hold: true });
  }
  await owner.setSessionRole(old, 'coordinator');
  const call = {
    kind: 'answer' as const, from: 's:worker', target: old, event: 'turn' as const,
    clientId: 'answer-event', requestId: 'ask_original', line: 'linked result', body: 'complete results',
  };
  const accepted = await w.gw.listen.receiveFar('peer', call);
  expect(accepted).toMatchObject({ ok: true, value: { delivery: 'queued' } });
  await owner.roleHandover({ role: 'coordinator', to: next });
  expect(await w.gw.listen.receiveFar('peer', call)).toEqual(accepted);
  expect(await answers(owner, old)).toEqual([]);
  const originalId = 'li:' + (accepted.ok && accepted.value.itemId);
  expect(w.gw.ioItems.listOfSession('s:worker@peer', { originalId })).toMatchObject({ value: { items: [] } });
  expect(w.gw.ioItems.listOfSession(old, { originalId })).toMatchObject({ value: { items: [] } });
  expect(w.gw.ioItems.listOfSession(next, { originalId })).toMatchObject({ value: { items: [{ body: call.body }] } });
  expect(await answers(owner, next)).toMatchObject([
    { from: 's:worker@peer', requestId: 'ask_original', summary: 'linked result', body: call.body },
  ]);
});

it('keeps the actual recipient after a pull while the asking role hands off the waiter', async () => {
  const w = await daemon();
  const owner = await w.client();
  const [old, next, recipient, another] = ['s:old', 's:next', 's:expert', 's:other'] as const;
  for (const sessionKey of [old, next, recipient, another]) {
    await owner.createSession({ sessionKey });
    await owner.listenHold({ target: sessionKey, hold: true });
  }
  await owner.setSessionRole(old, 'requester');
  await owner.setSessionRole(recipient, 'expert');
  const sender = await asSession(w, old);
  const ask = await sender.ask({ target: 'role:expert', line: 'Question for expert', waiter: { session: old } });
  const [item] = (await owner.listenNext({ target: recipient, item: ask.itemId! })).items;
  const originalId = 'li:' + ask.itemId;
  expect((await sender.itemsList({ originalId })).items).toMatchObject([{ id: originalId, awaitingAgentReply: true }]);
  await owner.roleHandover({ role: 'expert', to: another });
  await owner.roleHandover({ role: 'requester', to: next });
  const substitute = await asSession(w, another);
  await expect(substitute.tell({ target: item!.replyTo!, line: 'not mine' })).rejects.toMatchObject({ code: 'forbidden' });
  const actual = await asSession(w, recipient);
  const visible = [{ id: originalId, awaitingAgentReply: true }];
  expect((await owner.itemsList({ sessionKey: old, originalId })).items).toMatchObject(visible);
  expect((await actual.itemsList({ originalId })).items).toMatchObject(visible);
  for (const query of [{ originalId }, { askId: ask.requestId }, { sessionKey: old, kinds: ['ask'] as 'ask'[] }]) {
    const { items } = await sender.itemsList(query);
    expect(items).toMatchObject([{ id: originalId, from: { sessionKey: old } }]);
    expect(items[0]).not.toHaveProperty('awaitingAgentReply');
  }
  await expect(sender.itemsList({ originalId, sessionKey: recipient })).rejects.toMatchObject({ code: 'forbidden' });
  expect((await (await asSession(w, next)).itemsList({ originalId })).items).toEqual([]);
  expect(await substitute.listenSummary({ target: another })).not.toHaveProperty('answerDue');
  expect((await actual.listenSummary({ target: recipient })).answerDue?.items).toMatchObject([{ id: item!.id }]);
  await actual.tell({ target: item!.replyTo!, line: 'original answer' });
  expect(await answers(owner, old)).toEqual([]);
  expect(await answers(owner, next)).toMatchObject([{ requestId: ask.requestId, child: recipient, summary: expect.stringContaining('original answer') }]);
});

it('recovers a unique pending legacy question in place and keeps finished ones quiet through two restarts', async () => {
  const first = await daemon();
  const owner = await first.client();
  const from = 's:caller';
  const target = 's:child';
  const closed = 's:already-settled';
  for (const sessionKey of [from, target, closed]) {
    await owner.createSession({ sessionKey });
    await owner.listenHold({ target: sessionKey, hold: true });
  }
  const addLegacy = (child: string, requestId: string, id: string) => {
    const wait = { child: { sessionKey: child }, waiter: { session: from }, madeBy: `session:${from}`,
      events: ['turn' as const], until: 'turn' as const, answerBy: 'person' as const };
    first.gw.waits.dispatcher.register({ ...wait, id });
    const enq = first.gw.listen.manager.enqueue({ kind: 'ask', target: child, expect: 'reply',
      summary: 'original question', body: 'kept', from, requestId });
    if (!enq.ok) throw new Error(enq.code);
    first.gw.dispatches.record({ kind: 'request', by: { sessionKey: from }, target: { sessionKey: child, label: 'original question' },
      waiter: wait.waiter, waitId: id });
    return enq.item.id;
  };
  const queued = (source: string) => {
    const r = first.gw.listen.manager.enqueue({ kind: 'tell', target, expect: 'none', summary: 'prior note', from: source });
    if (!r.ok) throw new Error(r.code);
    return r.item.id;
  };
  const report = queued(from);
  const card = queued('role:lead');
  const human = queued('owner');
  const askId = 'ask_001122334455';
  const itemId = addLegacy(target, askId, 'wt_in_flight');
  const historical = addLegacy(closed, 'ask_abcdef123456', 'wt_closed');
  const registry = first.gw.waits.dispatcher.registry;
  registry.update({ ...registry.get('wt_closed')!, state: 'done', endedAt: Date.now() });
  first.gw.dispatches.settleWaitRequest('wt_closed', 'completed', { status: 'completed' });
  await first.stop();

  const second = await daemon({ dir: first.dir });
  const upgraded = await second.client();
  expect(second.gw.waits.dispatcher.registry.get('wt_in_flight')).toMatchObject({
    state: 'active', ask: { requestId: askId, itemId }, until: { inputId: 'wake:' + itemId },
  });
  expect(second.gw.listen.manager.delivery(report)).toMatchObject({ state: 'pending', mode: 'quiet' });
  for (const id of [card, human]) expect(second.gw.listen.manager.delivery(id)?.mode).not.toBe('quiet');
  expect(second.gw.listen.manager.delivery(historical)).toMatchObject({ state: 'pending', mode: 'quiet' });
  await upgraded.listenHold({ target: closed, hold: false });
  await second.gw.listen.manager.idleTarget(closed);
  expect(inputs(second, closed)).toHaveLength(0);
  await upgraded.input(target, 'different work');
  await until(() => done(second, target) === 1);
  await second.gw.waits.dispatcher.idle();
  expect(await answers(upgraded, from)).toEqual([]);
  await second.stop();

  const third = await daemon({ dir: first.dir });
  const admin = await third.client();
  const recipient = await asSession(third, target);
  const reader = await asSession(third, closed);
  const [archived] = (await reader.listenNext({ kinds: ['ask'], once: true })).items;
  expect(archived).toMatchObject({ id: historical, expect: 'none', body: 'kept' });
  expect(archived).not.toHaveProperty('replyTo');
  expect((await reader.itemsList({ askId: 'ask_abcdef123456' })).items).toMatchObject([{ code: 'ask_closed', hasBody: true }]);
  const [q] = (await recipient.listenNext({ kinds: ['ask'], once: true })).items;
  expect(q).toMatchObject({ id: itemId, replyTo: 'reply:' + itemId, body: 'kept' });
  expect(await reader.listenSummary({ target: closed })).not.toHaveProperty('answerDue');
  expect((await recipient.listenSummary({ target })).answerDue?.items).toMatchObject([{ id: itemId, requestId: askId }]);
  await recipient.tell({ target: q!.replyTo!, line: 'actual answer' });
  expect(await answers(admin, from)).toMatchObject([{ requestId: askId, summary: 'actual answer' }]);
  expect((await admin.itemsList({ askId })).items).toHaveLength(2);
  expect(third.gw.waits.dispatcher.registry.get('wt_in_flight')?.state).toBe('done');
  expect(third.gw.waits.dispatcher.registry.get('wt_closed')?.state).toBe('done');
});

it('reports unbound legacy requests to their original waiters without changing ordinary turn waits', async () => {
  const first = await daemon();
  const owner = await first.client();
  const from = 's:caller';
  const target = 's:child';
  for (const sessionKey of [from, target]) {
    await owner.createSession({ sessionKey });
    await owner.listenHold({ target: sessionKey, hold: true });
  }
  const wait = {
    child: { sessionKey: target }, waiter: { session: from }, madeBy: `session:${from}`,
    events: ['turn' as const], until: 'turn' as const, answerBy: 'person' as const,
  };
  const dispatcher = first.gw.waits.dispatcher;
  dispatcher.register({ ...wait, id: 'wt_request' });
  first.gw.dispatches.record({ kind: 'request', by: { sessionKey: from }, target: { sessionKey: target, label: 'legacy' }, waiter: wait.waiter, waitId: 'wt_request' });
  dispatcher.register({ ...wait, id: 'wt_far', madeBy: 'far:s:remote@peer', waiter: { session: 's:remote@peer' } });
  dispatcher.register({ ...wait, id: 'wt_normal' });
  await first.stop();
  const next = await daemon({ dir: first.dir });
  const restored = next.gw.waits.dispatcher.registry;
  expect(restored.get('wt_request')?.state).toBe('done');
  expect(restored.get('wt_far')?.state).toBe('done');
  expect(restored.get('wt_normal')?.state).toBe('active');
  const admin = await next.client();
  expect(await answers(admin, from)).toMatchObject([{ event: 'failed', summary: expect.stringContaining('ask_unbound') }]);
  const sent: { link: string; call: FarCall }[] = [];
  next.gw.listen.setFarRelay({ send: async (link, call) => {
    sent.push({ link, call });
    return { ok: true, value: { delivery: 'queued' } };
  } });
  await until(() => sent.length > 0, 4500);
  expect(sent).toMatchObject([{ link: 'peer', call: { kind: 'answer', target: 's:remote', event: 'failed', line: expect.stringContaining('ask_unbound') } }]);
  await admin.input(target, 'normal turn');
  await until(() => restored.get('wt_normal')?.state === 'done');
  expect(await answers(admin, from)).toHaveLength(1);
  expect((await admin.dispatched({ by: from })).dispatches).toMatchObject([{ state: 'failed', outcome: { status: 'ask_unbound' } }]);
});

it('aio wait leaves an earlier answer from the same child in the queue, even on a completed wait retry', async () => {
  const w = await daemon();
  const admin = await w.client();
  const from = 's:dispatcher';
  const child = 's:worker';
  for (const sessionKey of [from, child]) {
    await admin.createSession({ sessionKey });
    await admin.listenHold({ target: sessionKey, hold: true });
  }
  const session = await asSession(w, from);
  const recipient = await asSession(w, child);
  const ask = await session.ask({ target: child, line: 'What colour?', waiter: { session: from } });
  await recipient.listenNext({ target: child, item: ask.itemId });
  await recipient.tell({ target: `reply:${ask.itemId}`, topic: 'forged', line: 'blue' });
  await until(() => w.gw.listen.manager.pendingCount(from) === 1);
  const { token } = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey: from, agent: 'default', machineId: null, bid: null });
  vi.stubEnv('AIO_SESSION_PASS', token);
  cleanups.push(() => { vi.unstubAllEnvs(); });
  const args = ['wait', child, '--id', 'next-job', '--socket', w.config.socketPath, '--json'];
  const detached = await cli([...args, '--detach']);
  args.push('--timeout', '3s');
  expect(detached.code, detached.err).toBe(0);
  const wait = JSON.parse(detached.out);
  expect(wait.waiter).toEqual({ session: from });
  expect(wait.id).not.toBe(ask.waitId);
  await admin.input(child, 'finish a different job');
  await until(() => w.gw.listen.manager.pendingCount(from) === 2);
  const first = await cli(args);
  expect(first.code, first.err).toBe(0);
  expect(JSON.parse(first.out)).toMatchObject({ child, kind: 'session', clientId: expect.stringMatching(`^wait:${wait.id}:`) });
  const again = await cli(args);
  expect(JSON.parse(again.out)).toMatchObject({ state: 'done', wait: wait.id });
  const receipts = (await session.listenNext({ target: from, child, kinds: ['session'] })).items;
  expect(receipts[0]).not.toHaveProperty('topic');
  expect(receipts).toMatchObject([
    { requestId: ask.requestId, summary: 'blue' },
  ]);
});

it('pages sparse topic history at one timestamp without trimming or matching summary text', async () => {
  const w = await daemon();
  const owner = await w.client();
  const topic = ' Flow:42 ';
  const at = 1000;
  const db = w.gw.listen.manager.db;
  const insert = db.prepare(`
    INSERT INTO listen_items (id, target, kind, expect, from_id, summary, body, created_at, state, topic)
    VALUES (?, 's:reader', 'tell', 'none', 's:writer', ?, 'private', ?, 'delivered', ?)
  `);
  const labels = [topic.trim(), topic.toLowerCase(), topic + 'x', null];
  for (let i = 0; i <= 300; i++) {
    insert.run('li_' + String(i).padStart(12, '0'), topic, at, i % 100 === 0 ? topic : labels[i % labels.length]!);
  }
  const filters = { topic, kind: 'tell' as const, since: at, until: at, addressee: 'agent:s:reader', limit: 2 };
  const first = await owner.itemsList(filters);
  expect(first.hasMore).toBe(true);
  expect(first.nextCursor).toBeTruthy();
  const last = await owner.itemsList({ ...filters, cursor: first.nextCursor });
  expect(last.hasMore).toBe(false);
  const rows = [...first.items, ...last.items];
  expect(rows.map(r => r.id)).toEqual([300, 200, 100, 0].map(n => 'li:li_' + String(n).padStart(12, '0')));
  expect(rows.every(r => r.topic === topic && r.hasBody && !('body' in r))).toBe(true);
  expect((await owner.itemsList({ topic, since: at + 1 })).items).toEqual([]);
  expect((await owner.itemsList({ topic, until: at - 1 })).items).toEqual([]);
  expect((await owner.itemsList({ topic, nobody: true })).items).toEqual([]);
  expect((await owner.itemsList({ topic, addressee: 'agent:s:other' })).items).toEqual([]);
  const args = ['items', '--socket', w.config.socketPath, '--topic'];
  expect((await cli(['items', '--help'])).out).toContain('--topic <id>');
  await expect(cli([...args, ''])).rejects.toThrow('invalid --topic');
  expect(JSON.parse((await cli([...args, topic, '--json'])).out).items).toEqual(rows);
  for (const invalid of ['', '  ', 'bad\nline', 'x'.repeat(257), 42]) {
    expect(w.gw.ioItems.listOfSession('s:reader', { topic: invalid as string })).toMatchObject({ ok: false, code: 'bad_request' });
  }
});

it('claims only the selected quiet answer and replays its durable delivery without waking the asker', async () => {
  const w = await daemon();
  const admin = await w.client();
  const from = 's:quiet';
  const target = 's:reader';
  for (const sessionKey of [from, target]) await admin.createSession({ sessionKey });
  await admin.listenHold({ target, hold: true });
  const sender = await asSession(w, from);
  const reader = await asSession(w, target);
  const q = { target, waiter: { session: from }, line: 'first?', topic: 'project' };
  const first = await sender.ask(q);
  const other = await sender.ask({ ...q, line: 'second?', topic: 'other' });
  await reader.listenNext({ target, kinds: ['ask'], once: true });
  const body = report('all work');
  const message = { target: 'reply:' + first.itemId, line: 'done', body, clientId: 'done1', expect: 'quiet' as const };
  await expect(sender.tell(message)).rejects.toMatchObject({ code: 'forbidden' });
  await expect(reader.tell({ ...message, target: from })).rejects.toMatchObject({ code: 'bad_request' });
  await expect(reader.tell({ ...message, urgent: true })).rejects.toMatchObject({ code: 'bad_request' });
  const registry = w.gw.waits.dispatcher.registry;
  const ack = vi.spyOn(registry, 'ackAskDelivery').mockImplementation(() => {});
  const reply = await cli(['tell', message.target, message.line, '--quiet', '--body', body, '--id', message.clientId, '--socket', w.config.socketPath, '--json']);
  expect(reply.code, reply.err).toBe(0);
  expect(JSON.parse(reply.out)).toMatchObject({ delivery: 'delivered', reason: 'quiet' });
  expect(registry.pendingAskDeliveries()).toMatchObject([{ delivery: { answer: { replyMode: 'quiet', body } } }]);
  expect(registry.get(other.waitId!)?.state).toBe('active');
  ack.mockRestore();
  await w.stop();
  const next = await daemon({ dir: w.dir });
  const recipient = await asSession(next, target);
  const asker = await asSession(next, from);
  await until(() => !next.gw.waits.dispatcher.registry.pendingAskDeliveries().length);
  expect(await recipient.tell(message)).toMatchObject({ reason: 'quiet' });
  await expect(recipient.tell({ ...message, expect: 'none' })).rejects.toMatchObject({ code: 'bad_state' });
  await next.gw.listen.manager.idleTarget(from);
  expect(inputs(next, from)).toEqual([]);
  const thread = await asker.itemsList({ askId: first.requestId, topic: q.topic });
  const answers = thread.items.filter(i => i.code === 'answer');
  expect(answers).toHaveLength(1);
  expect((await asker.itemsList({ originalId: answers[0]!.id })).items[0]?.body).toBe(body);
  const pull = { target: from, kinds: ['session' as const], once: true, topic: q.topic };
  expect((await asker.listenNext({ ...pull, topic: 'other' })).items).toEqual([]);
  expect((await asker.listenNext(pull)).items).toMatchObject([{ replyMode: 'quiet', event: 'turn', requestId: first.requestId, child: target, summary: 'done', bodyRef: answers[0]!.id, createdAt: expect.any(Number) }]);
  expect((await asker.listenNext(pull)).items).toEqual([]);
});

it('relays a quiet final answer with a distinct kind and keeps it pull-only across handover', async () => {
  const w = await daemon();
  const admin = await w.client();
  const [from, target, next] = ['s:leader', 's:worker', 's:replacement'] as const;
  for (const sessionKey of [from, target, next]) await admin.createSession({ sessionKey });
  await admin.setSessionRole(from, 'leader');
  await admin.listenHold({ target, hold: true });
  const call = { kind: 'ask' as const, target, from, requestId: 'ask_remote', line: 'done?', topic: 'remote' };
  const sent: FarCall[] = [];
  w.gw.listen.setFarRelay({ send: async (_, answer) => {
    sent.push(answer);
    return w.gw.listen.receiveFar('back', answer);
  } });
  expect(await w.gw.listen.receiveFar('peer', call)).toMatchObject({ ok: true });
  const worker = await asSession(w, target);
  const [question] = (await worker.listenNext({ target, kinds: ['ask'], once: true })).items;
  expect((await worker.listenSummary({ target })).answerDue?.items).toMatchObject([{ id: question!.id, requestId: call.requestId }]);
  await worker.tell({ target: question!.replyTo!, line: 'done', body: 'full', expect: 'quiet' });
  await until(() => sent.length === 1);
  expect(sent[0]).toMatchObject({ kind: 'quietAnswer', target: from, from: target, event: 'turn', requestId: call.requestId, topic: call.topic, body: 'full' });
  await admin.roleHandover({ role: 'leader', to: next });
  await w.gw.listen.receiveFar('back', sent[0]!);
  await w.gw.listen.manager.idle();
  expect(await answers(admin, from)).toEqual([]);
  expect(await answers(admin, next)).toMatchObject([{ replyMode: 'quiet', requestId: call.requestId, from: target + '@back', body: 'full' }]);
  expect(await answers(admin, next)).toEqual([]);
});

it('retains one quiet answer beyond the normal retry window, even when the remote acknowledgement is lost', async () => {
  const w = await daemon();
  const admin = await w.client();
  const [from, target] = ['s:asker', 's:worker'] as const;
  for (const sessionKey of [from, target]) await admin.createSession({ sessionKey });
  await admin.listenHold({ target, hold: true });
  const call = { kind: 'ask' as const, target, from, requestId: 'ask_outage', line: 'done?', topic: 'build' };
  expect(await w.gw.listen.receiveFar('peer', call)).toMatchObject({ ok: true });
  const worker = await asSession(w, target);
  const [question] = (await worker.listenNext({ target, kinds: ['ask'], once: true })).items;
  const attempts: FarCall[] = [];
  const delays: number[] = [];
  const retry = vi.spyOn(w.gw.listen as unknown as { retryAfter(ms: number, run: () => void): void }, 'retryAfter')
    .mockImplementation((ms, run) => {
      delays.push(ms);
      if (delays.length <= 7) queueMicrotask(run);
    });
  const registry = w.gw.waits.dispatcher.registry;
  w.gw.listen.setFarRelay({ send: async (_, answer) => {
    attempts.push(answer);
    if (attempts.length === 1) return { ok: false, code: 'bad_request', message: 'unrecognized answer event' };
    if (attempts.length === 2) return { ok: false, code: 'unknown_method', message: 'restarting relay' };
    if (attempts.length === 3) return { ok: false, code: 'rate_limited', message: 'later', retryable: true, detail: { retryAfterMs: 45_000 } };
    if (attempts.length >= 7) {
      const received = await w.gw.listen.receiveFar('back', answer);
      if (attempts.length === 8) return received;
    }
    return { ok: false, code: 'unavailable', message: 'disconnected', retryable: true };
  } });
  try {
    const outcome = await worker.tell({ target: question!.replyTo!, line: 'checked', body: 'report', expect: 'quiet' });
    expect(outcome).toMatchObject({ delivery: 'queued', reason: 'quiet' });
    await until(() => registry.pendingAskDeliveries().length === 0);
    expect(delays).toEqual([2000, 10000, 45000, 60000, 120000, 120000, 120000]);
    expect(attempts).toEqual(Array(8).fill(attempts[0]));
    expect(attempts[0]).toMatchObject({ kind: 'quietAnswer', requestId: call.requestId });
    expect(inputs(w, from)).toHaveLength(0);
    expect(await answers(admin, from)).toMatchObject([{ replyMode: 'quiet', requestId: call.requestId, body: 'report' }]);
    expect(await answers(admin, from)).toHaveLength(0);
  } finally {
    retry.mockRestore();
  }
});

it('keeps a busy asker quiet while a later default reply still wakes it', async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const w = await daemon({ script: async () => { await promise; } });
  const admin = await w.client();
  const from = 's:active';
  const target = 's:recipient';
  await admin.createSession({ sessionKey: target });
  await admin.listenHold({ target, hold: true });
  await admin.input(from, 'working');
  await until(() => !!w.gw.hub.snapshot(from).turn);
  const caller = await asSession(w, from);
  const reader = await asSession(w, target);
  const q = { target, waiter: { session: from }, topic: 'busy' };
  const first = await caller.ask({ ...q, line: 'report?' });
  const second = await caller.ask({ ...q, line: 'decision?' });
  await reader.listenNext({ target, kinds: ['ask'], once: true });
  try {
    await reader.tell({ target: 'reply:' + first.itemId, line: 'private report', expect: 'quiet' });
    await w.gw.listen.manager.idle();
    expect(inputs(w, from)).toHaveLength(1);
  } finally {
    resolve();
  }
  await until(() => done(w, from) === 1);
  await reader.tell({ target: 'reply:' + second.itemId, line: 'decision ready' });
  await until(() => done(w, from) === 2);
  expect(inputs(w, from)).toHaveLength(2);
  expect(inputs(w, from)[1]).toContain('decision ready');
  expect(inputs(w, from)[1]).not.toContain('private report');
  const pull = await cli(['listen', '--once', '--for', 'session', '--topic', 'busy', '--target', from, '--socket', w.config.socketPath, '--json']);
  expect(pull.code, pull.err).toBe(0);
  expect(JSON.parse(pull.out).items).toMatchObject([{ requestId: first.requestId, replyMode: 'quiet' }]);
});

it('keeps separate answers due across a reminder, mixed final, preview and restart', async () => {
  const target = 's:expert';
  const from = 's:caller';
  const topic = 'Flow:due';
  const w = await daemon();
  const owner = await w.client();
  for (const sessionKey of [target, from]) {
    await owner.createSession({ sessionKey });
    await owner.listenHold({ target: sessionKey, hold: true });
  }
  const caller = await asSession(w, from);
  const reader = await asSession(w, target);
  const ask = { target, topic, waiter: { session: from }, body: report('hidden') };
  const a = await caller.ask({ ...ask, line: 'first?' });
  const b = await caller.ask({ ...ask, line: 'second?\n\u202e$(false)' });
  expect(await reader.listenSummary({ target })).not.toHaveProperty('answerDue');
  await reader.listenNext({ target, kinds: ['ask'], once: true });
  const log = w.gw.hub.log;
  const turnId = 'mixed';
  const inputId = 'wake:' + a.itemId;
  const append = (body: Body) => log.append(target, {
    ts: Date.now(), turnId, level: 'primary', audience: 'answer', durability: 'durable', body,
  });
  append({ t: 'input.admitted', inputId, disposition: 'queued', input: {
    inputId, content: [{ type: 'text', text: 'question' }], replyRoute: null,
    origin: { kind: 'system', principal: null, via: 'listen', evidence: 'daemon', adapter: 'listen' },
    channelContext: { askItem: a.itemId }, waitForTurn: true,
  } });
  append({ t: 'turn.started', turnId, inputIds: [inputId], replyRoute: null });
  append({ t: 'input.consumed', turnId, inputIds: [inputId] });
  append({ t: 'session.state', state: 'stalled' });
  w.gw.waits.dispatcher.pumpChild(target);
  expect((await reader.listenSummary({ target })).answerDue?.items).toHaveLength(2);
  expect((await caller.listenSummary({ target: from })).answerDue).toBeUndefined();
  const reminder = (await caller.itemsList({ askId: a.requestId })).items.find(i => i.kind === 'notice');
  expect(reminder).toMatchObject({ requestId: a.requestId });
  expect(reminder).not.toHaveProperty('awaitingAgentReply');
  append({ t: 'input.consumed', turnId, inputIds: ['other'] });
  append({ t: 'text.snapshot', text: 'ambiguous final', final: true });
  append({ t: 'turn.completed', turnId, status: 'completed' });
  w.gw.waits.dispatcher.pumpChild(target);
  await w.gw.waits.dispatcher.idle();
  const state = () => ({
    waits: w.gw.waits.dispatcher.registry.list({ child: target }),
    rows: w.gw.listen.manager.db.prepare('SELECT id, state, read_at, delivered_at FROM listen_items ORDER BY seq').all(),
    head: log.head(target),
  });
  const before = state();
  expect(before.waits.map(x => x.state)).toEqual(['active', 'active']);
  const page = await reader.listenSummary({ target, topic, latest: true, limit: 1 });
  expect(page).toMatchObject({ count: 0, subjects: [], groups: [], answerDue: {
    items: [{ id: b.itemId, requestId: b.requestId, replyTo: 'reply:' + b.itemId, summary: 'second? $(false)', topic, createdAt: expect.any(Number) }],
    nextCursor: expect.any(String),
  } });
  expect(JSON.stringify(page)).not.toMatch(/hidden|ambiguous|wt_ask/);
  const cursor = page.answerDue!.nextCursor!;
  await expect(caller.listenSummary({ target, topic, cursor })).rejects.toMatchObject({ code: 'forbidden' });
  await expect(caller.listenSummary({ target: from, topic, cursor })).rejects.toMatchObject({ code: 'bad_request' });
  await expect(reader.listenSummary({ target, cursor })).rejects.toMatchObject({ code: 'bad_request' });
  expect(await reader.listenSummary({ target, topic: 'flow:due' })).not.toHaveProperty('answerDue');
  const preview = await cli(['listen', '--summary', '--target', target, '--topic', topic, '--limit', '1', '--socket', w.config.socketPath]);
  expect(preview.out).toContain('aio items --original li:' + b.itemId);
  expect(preview.out).toContain('aio tell reply:' + b.itemId);
  expect(preview.out).toContain('--cursor ' + cursor);
  expect(state()).toEqual(before);
  await w.stop();

  const next = await daemon({ dir: w.dir });
  const expert = await asSession(next, target);
  expect(await expert.listenSummary({ target, topic, latest: true, limit: 1 })).toEqual(page);
  const changes: IoItemRecord[] = [];
  const off = next.gw.onItemChange(next.gw.localOrigin(''), item => changes.push(item));
  const original = async (id: string) => (await expert.itemsList({ originalId: 'li:' + id })).items[0];
  for (const id of [b.itemId!, a.itemId!]) {
    expect(await original(id)).toMatchObject({ awaitingAgentReply: true, body: ask.body });
    await expert.tell({ target: 'reply:' + id, line: 'individual', ...(id === b.itemId ? { expect: 'quiet' as const } : {}) });
    await until(() => changes.find(item => item.id === 'li:' + id && !item.awaitingAgentReply));
    expect(await original(id)).not.toHaveProperty('awaitingAgentReply');
    if (id === b.itemId) {
      const sender = await asSession(next, from);
      await sender.tell({ target, line: 'unread', topic });
      const newer = await sender.ask({ ...ask, line: 'newer?' });
      await expert.listenNext({ target, item: newer.itemId! });
      const continuation = await expert.listenSummary({ target, topic, cursor });
      expect(continuation).toEqual({ target, count: 0, groups: [], hasMore: false,
        answerDue: { items: [expect.objectContaining({ id: a.itemId, requestId: a.requestId })] } });
      expect((await expert.listenSummary({ target })).count).toBe(1);
      await sender.waitRemove(newer.waitId!);
      expect(await original(newer.itemId!)).not.toHaveProperty('awaitingAgentReply');
    }
  }
  off();
  expect(await expert.listenSummary({ target })).not.toHaveProperty('answerDue');
});

it('requires a read receipt and exact active session wait on both projections', async () => {
  const w = await daemon();
  const owner = await w.client();
  const from = 's:from';
  const target = 's:to';
  for (const sessionKey of [target, from]) {
    await owner.createSession({ sessionKey });
    await owner.listenHold({ target: sessionKey, hold: true });
  }
  const sender = await asSession(w, from);
  const reader = await asSession(w, target);
  const ask = await sender.ask({ target, line: 'ready?', waiter: { session: from } });
  const person = await owner.ask({ target, line: 'human', waiter: { person: 'me', route: 'none' } });
  const manager = w.gw.listen.manager;
  manager.markDelivered([ask.itemId!], Date.now(), false, 'listen');
  manager.markTyped([ask.itemId!]);
  await reader.listenNext({ target, item: person.itemId! });
  const check = async (due: boolean) => {
    const page = await reader.listenSummary({ target });
    const { items } = await owner.itemsList({ kinds: ['ask'] });
    expect(page.answerDue?.items.map(q => q.id)).toEqual(due ? [ask.itemId] : undefined);
    expect(items.filter(i => i.awaitingAgentReply).map(i => i.id)).toEqual(due ? ['li:' + ask.itemId] : []);
    expect(items.filter(i => !i.awaitingAgentReply).every(i => !('awaitingAgentReply' in i))).toBe(true);
  };
  await check(false);
  expect(await reader.waitList({ child: target })).toEqual([]);
  await reader.listenNext({ target, item: ask.itemId! });
  await check(true);
  const registry = w.gw.waits.dispatcher.registry;
  const active = registry.get(ask.waitId!)!;
  registry.update({ ...active, waiter: { session: 's:different' } });
  const originalId = 'li:' + ask.itemId;
  const sent = (await sender.itemsList({ originalId })).items;
  expect(sent).toMatchObject([{ id: originalId }]);
  expect(sent[0]).not.toHaveProperty('awaitingAgentReply');
  expect((await reader.itemsList({ askId: ask.requestId })).items).toMatchObject([{ id: originalId, awaitingAgentReply: true }]);
  const far = 's:from@peer';
  registry.update({ ...active, waiter: { session: far }, ask: { ...active.ask!, far: true } });
  await check(true);
  expect(w.gw.listen.answerDue(ask.itemId!, far)).toBeUndefined();
  expect(w.gw.listen.answerDue(ask.itemId!, target)).toMatchObject({ id: ask.itemId });
  for (const change of [
    { ask: { ...active.ask!, requestId: person.requestId } },
    { ask: { ...active.ask!, itemId: person.itemId! } },
    { child: { sessionKey: from } },
    { ask: undefined },
  ]) {
    registry.update({ ...active, ...change });
    await check(false);
  }
  registry.update(active);
  await check(true);
  registry.delete(active.id);
  await check(false);

  const last = await sender.ask({ target, line: 'last?', waiter: { session: from } });
  await reader.listenNext({ target, item: last.itemId! });
  expect((await reader.listenSummary({ target })).answerDue?.items).toMatchObject([{ id: last.itemId }]);
  w.gw.hub.log.append(target, {
    ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable',
    body: { t: 'notice', code: 'session_ended', message: 'finished' },
  });
  w.gw.waits.dispatcher.pumpChild(target);
  expect(registry.get(last.waitId!)?.state).toBe('done');
  await check(false);
});

it('pages six same-time receipts and clears the original markers when the waiter hands over to the child', async () => {
  const w = await daemon();
  const owner = await w.client();
  const from = 's:lead';
  const target = 's:child';
  for (const sessionKey of [from, target]) {
    await owner.createSession({ sessionKey });
    await owner.listenHold({ target: sessionKey, hold: true });
  }
  await owner.setSessionRole(from, 'lead');
  const caller = await asSession(w, from);
  const worker = await asSession(w, target);
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const sent = await caller.ask({ target, line: 'question ' + i, waiter: { session: from }, topic: 'flow' });
    ids.unshift(sent.itemId!);
    await worker.listenNext({ target, item: sent.itemId! });
  }
  w.gw.listen.manager.db.prepare("UPDATE listen_items SET created_at = 1000 WHERE kind = 'ask'").run();
  const first = await worker.listenSummary({ target });
  expect(first.answerDue?.items.map(q => q.id)).toEqual(ids.slice(0, 5));
  expect(first.answerDue?.items.every(q => q.createdAt === 1000)).toBe(true);
  const cursor = first.answerDue!.nextCursor!;
  const more = await cli(['listen', '--summary', '--latest', '--target', target, '--cursor', cursor, '--socket', w.config.socketPath]);
  expect(more.out).toContain('reply:' + ids[5]);
  expect(more.out).not.toMatch(/unread|Claim one/);
  const weaker = await w.gw.listen.summary({
    kind: 'system', principal: { id: 'client:test', labels: ['owner'] }, adapter: 'client', via: 'client', evidence: 'daemon',
  }, { target });
  expect(weaker).toMatchObject({ ok: true, value: { count: 0 } });
  expect(weaker).not.toHaveProperty('value.answerDue');
  const cleared = new Set<string>();
  const off = w.gw.onItemChange(w.gw.localOrigin(''), item => {
    if (item.kind === 'ask' && !item.awaitingAgentReply) cleared.add(item.id);
  });
  await owner.roleHandover({ role: 'lead', to: target });
  await until(() => cleared.size === ids.length);
  off();
  expect(cleared).toEqual(new Set(ids.map(id => 'li:' + id)));
  expect(await worker.listenSummary({ target })).not.toHaveProperty('answerDue');
});
