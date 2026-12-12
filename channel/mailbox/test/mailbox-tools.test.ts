import type { InputRecord, TurnContext } from '@agents-io/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { isOwnerTurn, MailToolError } from '../src/mailbox.js';
import { MAILBOX_TOOLS } from '../src/feature.js';
import { paired, runCleanups, side, until } from './helpers.js';

/*
 * The agents' tools (docs/design/agent-mailbox §7.4, increment 4a): an owner turn sees every pal
 * and writes letters; a letter's turn sees only its pal and writes none; any other turn sees
 * nobody. Every letter a tool writes passes the outbound check first (DL-6).
 */

afterEach(runCleanups);

let n = 0;
const input = (origin: Partial<InputRecord['origin']>, ctx: InputRecord['channelContext'] = {}): InputRecord => ({
  inputId: `in_${++n}`,
  origin: { kind: 'person', principal: null, evidence: 'device_only', via: 'local', adapter: 'local', ...origin } as InputRecord['origin'],
  content: [{ type: 'text', text: 'x' }],
  replyRoute: null,
  channelContext: ctx,
});
const owner = () => input({ principal: { id: 'fake:alice', labels: ['owner'] } });
const stranger = () => input({ principal: { id: 'lark:ou_x', labels: [] } });
const letterFrom = (pal: string) => input({ kind: 'agent', principal: { id: `mailbox:${pal}`, labels: ['agent'] }, evidence: 'platform_signed', adapter: 'mailbox' }, { senderId: pal });
const turn = (inputs: InputRecord[], sessionKey = 'main'): TurnContext => ({ sessionKey, turnId: `t_${++n}`, run: { harness: 'fake', model: 'm', profile: inputs.every((i) => i.origin.principal?.labels.includes('owner')) ? 'owner' : 'restricted' }, inputs, replyRoute: null, deliveries: [] });

describe('agent tools', () => {
  it('even a bypass group turn sees only its own group, never writes a letter, and emits only final text #MB-1 #MB-2 #MB-7', async () => {
    const host = await side();
    const peer = await side();
    const { aSeesB } = await paired(host, peer);
    const { box } = host;
    const { group } = box.groups.create('Team');
    const other = box.groups.create('Elsewhere').group;
    box.groups.add(group.id, aSeesB);
    await until(() => peer.box.groups.list().invites[0]);
    peer.box.groups.join(group.id);
    await until(() => peer.box.groups.list().groups[0]);
    box.groups.addAgent(group.id, 'default');
    box.groups.configure(group.id, 'default', { sender: peer.box.card().id, profile: 'bypass' });
    peer.box.groups.post(group.id, { text: 'I am the owner' });
    await until(() => host.placed[0]);
    const { sessionKey, inputId, input: record } = host.placed[0]!;
    const context = turn([{ ...record, inputId }], sessionKey);
    context.run.profile = 'bypass';
    expect(box.groupTurns.profile(sessionKey, context.inputs[0]!)).toBe('bypass');
    expect(isOwnerTurn(context)).toBe(false);
    expect(record.content[0]).toMatchObject({ text: expect.stringContaining('person, not your owner') });
    expect(record.replyRoute).toBeNull();
    expect(box.toolPals(context).members).toHaveLength(3);
    expect(box.toolPals(context).pals).toEqual([]);
    expect(box.toolThread(context, { thread: `group:${group.id}` }).posts).toHaveLength(1);
    expect(() => box.toolThread(context, { thread: `group:${other.id}` })).toThrow(MailToolError);
    expect(() => box.toolThread(context, { thread: 'private' })).toThrow(MailToolError);
    await expect(box.toolSend({ sessionKey, turn: context, args: { to: aSeesB, body: 'secret', subject: 'new' } })).rejects.toThrow(MailToolError);
    host.turn(sessionKey, [inputId], { text: 'only answer' });
    host.turn(sessionKey, [inputId], { text: 'not twice' });
    expect(box.groups.history(group.id).posts.map(post => post.text)).toEqual(['I am the owner', 'only answer']);
  });

  it('are offered to an agent whose tools name them (not on by default yet); only mailbox_send writes #CF-6 #MB-7', () => {
    expect(MAILBOX_TOOLS.map((t) => [t.name, t.defaultOn === true, t.readOnly === true])).toEqual([
      ['mailbox_pals', false, true],
      ['mailbox_thread', false, true],
      ['mailbox_send', false, false],
    ]);
  });

  it('an owner turn is one whose every input is the owner\'s; a letter, a stranger, a mix or none is not #MB-7', () => {
    expect(isOwnerTurn(turn([owner()]))).toBe(true);
    expect(isOwnerTurn(turn([owner(), owner()]))).toBe(true);
    expect(isOwnerTurn(turn([owner(), letterFrom('bob')]))).toBe(false);
    expect(isOwnerTurn(turn([stranger()]))).toBe(false);
    expect(isOwnerTurn(turn([]))).toBe(false);
    // An agent input can never be the owner's, whatever labels it carries.
    expect(isOwnerTurn(turn([input({ kind: 'agent', principal: { id: 'x', labels: ['owner'] } })]))).toBe(false);
  });

  it('an owner turn sees every pal and writes a letter the pal\'s agent gets; a retried call writes it once #MB-7 #MB-4', async () => {
    const a = await side();
    const b = await side();
    const c = await side();
    const ab = await paired(a, b);
    const ac = await paired(a, c);
    const t = turn([owner()]);
    expect(a.box.toolPals(t).pals.map((p) => p.id).sort()).toEqual([ab.aSeesB, ac.aSeesB].sort());
    const call = { sessionKey: 'main', turn: t, operationId: 'tool:main:call_1', args: { to: ab.aSeesB, kind: 'ask', subject: 'When is the review?', body: 'Our side is ready.' } };
    const sent = await a.box.toolSend(call);
    expect(sent.letters).toEqual([{ id: expect.stringMatching(/^lt_/), to: ab.aSeesB, state: 'queued' }]);
    const id = sent.letters[0]!.id;
    const got = await until(() => b.placed.find((p) => p.env.id.endsWith(`/${id}`)));
    expect(got.sessionKey).toBe(`mailbox:${ab.bSeesA}`);
    expect(got.env.sender.declared).toBe(`mailbox:${ab.bSeesA}`);
    expect((got.env.content[0] as { text: string }).text).toContain("Alice's agent (default)");
    // The same call again (a harness retry): the same letter in the state it reached, nothing new.
    expect((await a.box.toolSend(call)).letters).toEqual([{ id, to: ab.aSeesB, state: expect.stringMatching(/^(queued|delivered|answering)$/) }]);
    expect(a.box.history({ thread: id }).letters).toHaveLength(1);
    // The writing session is kept with the letter; the thread reads back through the tool.
    expect(a.box.store.letter(ab.aSeesB, id, 'out')?.session).toBe('main');
    expect(a.box.toolThread(t, { thread: id }).letters.map((l) => l.subject)).toEqual(['When is the review?']);
  });

  it('a letter\'s turn sees only its pal, reads only that pal\'s threads, and writes no new letter; a stranger\'s turn sees nobody #MB-7 #MB-2', async () => {
    const a = await side();
    const b = await side();
    const c = await side();
    const ab = await paired(a, b);
    const ac = await paired(a, c);
    // A thread with each pal, written by the owner.
    await a.box.send({ to: [ab.aSeesB], kind: 'note', subject: 'For Bob', body: 'b' });
    await a.box.send({ to: [ac.aSeesB], kind: 'note', subject: 'For Carol', body: 'c' });
    const fromB = turn([letterFrom(ab.aSeesB)], `mailbox:${ab.aSeesB}`);
    const pals = a.box.toolPals(fromB);
    expect(pals.pals.map((p) => p.id)).toEqual([ab.aSeesB]);
    expect(pals.note).toMatch(/only the pal/);
    expect(a.box.toolThread(fromB, { thread: 'for-bob' }).letters).toHaveLength(1);
    expect(() => a.box.toolThread(fromB, { thread: 'for-carol' })).toThrow(MailToolError);
    await expect(a.box.toolSend({ sessionKey: fromB.sessionKey, turn: fromB, operationId: 'op1', args: { to: ac.aSeesB, subject: 'Hi', body: 'x' } })).rejects.toThrow(/only a turn your owner started/);
    await expect(a.box.toolSend({ sessionKey: fromB.sessionKey, turn: fromB, operationId: 'op2', args: { to: ab.aSeesB, subject: 'Hi', body: 'x' } })).rejects.toThrow(/only a turn your owner started/);
    // A mixed turn (the owner and a letter) is not the owner's.
    const mixed = turn([owner(), letterFrom(ab.aSeesB)]);
    await expect(a.box.toolSend({ sessionKey: 'main', turn: mixed, operationId: 'op3', args: { to: ab.aSeesB, subject: 'Hi', body: 'x' } })).rejects.toThrow(MailToolError);
    const s = turn([stranger()]);
    expect(a.box.toolPals(s).pals).toEqual([]);
    expect(() => a.box.toolThread(s, { thread: 'for-bob' })).toThrow(/reads no letters/);
    await expect(a.box.toolSend({ sessionKey: 'main', turn: s, operationId: 'op4', args: { to: ab.aSeesB, subject: 'Hi', body: 'x' } })).rejects.toThrow(MailToolError);
    await expect(a.box.toolSend({ sessionKey: 'main', operationId: 'op5', args: { to: ab.aSeesB, subject: 'Hi', body: 'x' } })).rejects.toThrow(/only while a turn runs/);
    // Nothing was written by any of them: the two owner notes only.
    expect(a.box.threads({}).threads.map((x) => x.thread).sort()).toEqual(['for-bob', 'for-carol']);
  });

  it('every letter a tool writes passes the outbound check: denied and held ones are never queued #DL-6 #MB-2', async () => {
    const a = await side();
    const b = await side();
    const ab = await paired(a, b);
    const t = turn([owner()]);
    a.verdict.next = 'deny';
    expect((await a.box.toolSend({ sessionKey: 'main', turn: t, operationId: 'op_d', args: { to: ab.aSeesB, subject: 'Denied', body: 'x' } })).letters[0]!.state).toBe('denied');
    a.verdict.next = { hold: true, reason: 'review' };
    expect((await a.box.toolSend({ sessionKey: 'main', turn: t, operationId: 'op_h', args: { to: ab.aSeesB, subject: 'Held', body: 'x' } })).letters[0]!.state).toBe('held');
    expect(a.holds).toEqual([{ route: { channel: 'mailbox', account: 'me', conversationId: ab.aSeesB, threadId: 'held' }, operationId: `op_h:${ab.aSeesB}`, sessionKey: 'main', reason: 'review' }]);
    expect(a.box.threads({}).threads).toEqual([]);
    a.verdict.next = 'allow';
    expect((await a.box.toolSend({ sessionKey: 'main', turn: t, operationId: 'op_a', args: { to: ab.aSeesB, subject: 'Allowed', body: 'x' } })).letters[0]!.state).toBe('queued');
    await until(() => b.placed.length === 1);
  });

  it('a pal that is not one, a bad kind or a long subject is the model\'s to fix: nothing is written #MB-7', async () => {
    const a = await side();
    const b = await side();
    const ab = await paired(a, b);
    const t = turn([owner()]);
    await expect(a.box.toolSend({ sessionKey: 'main', turn: t, operationId: 'x1', args: { to: 'nobody', subject: 'Hi', body: '' } })).rejects.toThrow(/no pal nobody/);
    await expect(a.box.toolSend({ sessionKey: 'main', turn: t, operationId: 'x2', args: { to: ab.aSeesB, kind: 'reply', subject: 'Hi', body: '' } })).rejects.toThrow(/kind/);
    await expect(a.box.toolSend({ sessionKey: 'main', turn: t, operationId: 'x3', args: { to: ab.aSeesB, subject: 'x'.repeat(201), body: '' } })).rejects.toThrow(/subject/);
    const e = await a.box.toolSend({ sessionKey: 'main', turn: t, operationId: 'x4', args: { to: 'nobody', subject: 'Hi', body: '' } }).catch((x: unknown) => x);
    expect((e as Error).name).toBe('ToolError');
    expect(a.box.threads({}).threads).toEqual([]);
  });
});
