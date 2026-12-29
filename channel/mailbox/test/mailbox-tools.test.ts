import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { PART } from '../src/group-files.js';
import { mintLetterId } from '../src/ids.js';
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
  it('scopes holder tools and replies to one group only, never mixed or unrelated turns #MB-2 #MB-7', async () => {
    const holders = new Map([['review', 'main']]);
    const host = await side({}, { holders });
    const { groups, groupTurns } = host.box;
    await host.box.ensureOn();
    const agent = 'role:review';
    const ids = ['First', 'Second'].map(name => {
      const { group } = groups.create(name);
      groups.addAgent(group.id, agent);
      groups.configure(group.id, agent, { listen: 'all', profile: 'bypass' });
      groups.post(group.id, { text: name });
      return group.id;
    });
    const inputs = host.placed.map(({ input, inputId }) => ({ ...input, inputId }));
    expect(inputs).toHaveLength(2);
    expect(groupTurns.scope(turn([inputs[0]!]))).toBe(ids[0]);
    expect(groupTurns.scope(turn(inputs))).toBeUndefined();
    expect(host.box.toolPals(turn(inputs)).pals).toEqual([]);
    expect(() => host.box.toolThread(turn(inputs), { thread: `group:${ids[0]}` })).toThrow(MailToolError);
    host.turn('main', [owner().inputId], { text: 'private' });
    host.turn('main', inputs.map(input => input.inputId), { text: 'cross-group' });
    groups.post(ids[0]!, { text: 'again' });
    host.turn('main', [host.placed[2]!.inputId, owner().inputId], { text: 'mixed' });
    expect(groupTurns.drafts()).toEqual([]);
    expect(ids.map(id => groups.history(id).posts.length)).toEqual([2, 1]);
    groups.configure(ids[0]!, agent, { listen: 'off' });
    groups.post(ids[0]!, { text: '@review' });
    holders.clear();
    groups.post(ids[1]!, { text: '@review' });
    expect(host.placed).toHaveLength(3);
    groups.removeAgent(ids[1]!, agent);
    expect(groups.settings(ids[1]!).settings).toEqual([]);
  });

  it('relays a role as an exact sender, restricted and mention-only by default #MB-1 #MB-2 #MB-7 #MB-8', async () => {
    const label = '校对: team';
    const agent = `role:${label}`;
    const host = await side();
    const peer = await side({}, { holders: new Map([[label, 'lead']]) });
    const { aSeesB } = await paired(host, peer);
    const { group } = host.box.groups.create('Team');
    const { id } = group;
    const { groups, groupTurns } = peer.box;
    host.box.groups.add(id, aSeesB);
    await until(() => groups.list().invites[0]);
    groups.join(id);
    await until(() => groups.list().groups[0]);
    expect(groups.roles()).toEqual([{ label, machine: 'local' }]);
    for (const invalid of ['role:', 'role:unknown', 'role:校对:  team', 'helper:other', 'missing']) expect(() => groups.addAgent(id, invalid)).toThrow();
    groups.addAgent(id, agent);
    const daemon = peer.box.card().id;
    const sender = `${daemon}:${agent}`;
    const member = await until(() => host.box.groups.list().groups[0]?.members.find(entry => entry.id === sender));
    expect(member).toEqual({ id: sender, daemon, agent, name: label, kind: 'role', addedBy: daemon });
    expect(groups.settings(id).settings).toEqual([{ agent, profile: 'restricted', mode: 'draft', listen: 'mention', senders: {} }]);
    expect(() => host.box.groups.configure(id, agent, { profile: 'bypass' })).toThrow();
    host.box.groups.addAgent(id, 'helper');
    host.box.groups.configure(id, 'helper', { sender, profile: 'bypass' });
    host.box.groups.post(id, { text: 'background' });
    host.box.groups.post(id, { text: 'question', mentions: [sender] });
    const placed = await until(() => peer.placed[0]);
    expect(placed.sessionKey).toBe('lead');
    const record = { ...placed.input, inputId: placed.inputId };
    expect(record.channelContext.mentioned).toBe(true);
    expect(groupTurns.profile('lead', record)).toBe('restricted');
    expect(isOwnerTurn(turn([record], 'lead'))).toBe(false);
    expect(peer.box.toolThread(turn([record], 'lead'), { thread: `group:${id}` }).posts).toHaveLength(2);
    peer.turn('lead', [record.inputId], { text: 'draft' });
    const draft = groupTurns.drafts()[0]!;
    expect(draft).toMatchObject({ agent, draft: 'draft', group: id });
    groupTurns.decide(draft.id, 'send');
    const response = await until(() => host.placed.find(entry => entry.input.channelContext.senderId === sender));
    expect(host.box.groupTurns.profile(response.sessionKey, { ...response.input, inputId: response.inputId })).toBe('bypass');
    expect(host.box.groups.history(id).posts.at(-1)?.author.agent).toBe(agent);
    expect(peer.placed).toHaveLength(1);
  });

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

  it('reads only posted files in a live group turn, with private verified copies and bounded pages', async () => {
    const host = await side();
    const { box } = host;
    await box.ensureOn();
    const g = box.groups;
    const { id } = g.create('Files').group;
    const other = g.create('Private').group.id;
    const bytes = Buffer.from('x'.repeat(6143) + '中文'.repeat(9000));
    const send = (room: string) => {
      const file = { id: randomBytes(16).toString('hex'), name: '报告.txt', mime: 'text/plain', size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex') };
      for (let i = 0; i * PART < bytes.length; i++) g.putFile(room, file.id, i, bytes.subarray(i * PART, (i + 1) * PART).toString('base64'));
      const post = mintLetterId();
      g.post(room, { id: post, text: 'read', file });
      return post;
    };
    const secret = send(other);
    g.addAgent(id, 'default');
    const post = send(id);
    await until(() => host.placed[0]);
    const { sessionKey, inputId, input: record } = host.placed[0]!;
    const context = turn([{ ...record, inputId }], sessionKey);
    expect(JSON.stringify(record.content)).toContain(post);
    expect(JSON.stringify(record.content)).not.toContain('中文');
    const request = { post, mode: 'download' as const };
    expect(() => box.toolFile(context, { ...request, post: secret })).toThrow(MailToolError);
    expect(() => box.toolFile(undefined, request)).toThrow(MailToolError);
    expect(() => box.toolFile(turn([owner()]), request)).toThrow(MailToolError);
    expect(() => box.toolFile(turn([...context.inputs, owner()], sessionKey), request)).toThrow(MailToolError);
    expect(() => box.toolFile(context, { post, mode: 'text', offset: bytes.length })).toThrow(MailToolError);
    let offset: number | null = 0;
    let result = '';
    while (offset !== null) {
      const page = box.toolFile(context, { post, mode: 'text', offset });
      if (!('text' in page)) throw Error('expected UTF-8 text');
      result += page.text;
      offset = page.next;
    }
    expect(result === bytes.toString()).toBe(true);
    const binary = box.toolFile(context, { post, mode: 'base64', offset: PART - 2 });
    expect(binary).toMatchObject({ base64: bytes.subarray(PART - 2, PART - 2 + 6144).toString('base64') });
    const copy = box.toolFile(context, request);
    if (!('hostPath' in copy)) throw Error('missing local copy');
    expect(readFileSync(copy.hostPath).equals(bytes)).toBe(true);
    expect(statSync(copy.hostPath).mode & 0o777).toBe(0o600);
    expect(box.toolFile(context, request)).toEqual(copy);
    g.removeAgent(id, 'default');
    expect(() => box.toolFile(context, request)).toThrow(MailToolError);
    box.turnCompleted({ sessionKey, turnId: context.turnId, status: 'failed' });
    expect(existsSync(copy.hostPath)).toBe(false);
  });

  it('are offered to an agent whose tools name them (not on by default yet); downloads and sends are not read-only #CF-6 #MB-7', () => {
    expect(MAILBOX_TOOLS.map((t) => [t.name, t.defaultOn === true, t.readOnly === true])).toEqual([
      ['mailbox_pals', false, true],
      ['mailbox_thread', false, true],
      ['mailbox_file', false, false],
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
