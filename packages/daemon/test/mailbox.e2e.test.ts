import { join } from 'node:path';
import { globSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { mailAsk, MailboxStore, type Group, type Post } from '@agents-io/channel-mailbox';
import { cli } from './cli-helpers.js';
import { daemon, until, type World } from './helpers.js';
import { mcpCall, mcpTools } from './output-tools-helpers.js';

/*
 * The agent mailbox end to end (docs/design/agent-mailbox §14.4): two daemons on one machine, each
 * with its own data directory, socket and mailbox port (an override entry with port 0), a fake
 * harness each and no `agents` or `tools` config; the owners act with `aio mail`.
 */

const listen = (o: { listen?: false } = {}) => ({ raw: { channels: [{ type: 'mailbox', ...(o.listen === false ? { listen: false } : { listen: { host: '127.0.0.1', port: 0 } }) }] } });

/** `aio mail <args>` against a daemon; the answer as JSON when asked with `--json`. */
async function mail(w: World, ...args: string[]) {
  const r = await cli(['mail', ...args, '--socket', w.config.socketPath]);
  return r;
}

async function json<T>(w: World, ...args: string[]): Promise<T> {
  const r = await mail(w, ...args, '--json');
  if (r.code !== 0) throw new Error(`aio mail ${args.join(' ')}: exit ${r.code}: ${r.err}`);
  return JSON.parse(r.out.trim().split('\n')[0]!) as T;
}

type Letter = { id: string; dir: 'in' | 'out'; kind: string; state: string; body: string; subject: string; thread: string; inReplyTo: string | null };

/** Pair `b` with `a` (a invites, b joins, a approves); both list the other. */
async function pair(a: World, b: World, names: [string, string]) {
  expect((await mail(a, 'name', names[0])).code).toBe(0);
  expect((await mail(b, 'name', names[1])).code).toBe(0);
  const inv = await mail(a, 'invite');
  expect(inv.code).toBe(0);
  expect(inv.out).toMatch(/^mailbox on, listening on :\d+\n/);
  const link = inv.out.split('\n')[1]!;
  expect(link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mailbox\/v1\/join#c=[a-z2-7]+&n=/);
  const joined = await json<{ request: string; pal: { id: string } }>(b, 'join', link);
  expect(joined.request).toMatch(/^rq_/);
  const waiting = await json<{ type: string; request: string }>(a, 'wait', '--timeout', '5');
  expect(waiting).toMatchObject({ type: 'request', request: joined.request });
  const approved = await json<{ pal: { id: string; mode: string } }>(a, 'approve', joined.request);
  expect(approved.pal.mode).toBe('draft');
  const theirs = await untilAsync(async () => (await json<{ pals: { id: string; state: string }[] }>(b, 'pals')).pals.find((p) => p.state === 'approved'));
  const mine = (await json<{ pals: { id: string; state: string }[] }>(a, 'pals')).pals.find((p) => p.state === 'approved')!;
  return { aSeesB: mine.id, bSeesA: theirs.id };
}

async function untilAsync<T>(get: () => Promise<T | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const read = async (w: World, thread: string) => (await json<{ letters: Letter[] }>(w, 'read', thread)).letters;

it('three owners share one ordered log across sleep; a removed member cannot post #MB-8', async () => {
  const home = await daemon(listen());
  const laptop = await daemon(listen({ listen: false }));
  const tablet = await daemon(listen({ listen: false }));
  await pair(home, laptop, ['Host', 'First']);
  await pair(home, tablet, ['Host', 'Second']);
  const { group } = await json<{ group: Group }>(home, 'group', 'create', 'Release');
  expect(group.id).toMatch(/^g_[a-z2-7]{16}$/);
  const directory = (world: World) => json<{ groups: Group[] }>(world, 'group', 'list');
  const history = async (world: World, count: number) => untilAsync(async () => {
    const { posts } = await json<{ posts: Post[] }>(world, 'group', 'read', group.id);
    return posts.length >= count && posts;
  });
  for (const [pal, world] of [['first', laptop], ['second', tablet]] as const) {
    await json(home, 'group', 'add', group.id, pal);
    expect(await json(world, 'wait', '--timeout', '5')).toMatchObject({ type: 'group.invite', group: group.id });
    await json(world, 'group', 'join', group.id);
  }
  for (const world of [home, laptop, tablet]) await untilAsync(async () => (await directory(world)).groups[0]?.members.length === 3 || false);
  const post = (world: World, text: string) => json(world, 'group', 'post', group.id, '--text', text);
  const results = await Promise.all([home, laptop, tablet].map((world, index) => mailAsk(world.config.socketPath, { op: 'group.post', group: group.id, text: `concurrent ${index}` })));
  expect(results.every(result => result.ok)).toBe(true);
  const first = await history(home, 3);
  expect(first.map(entry => entry.seq)).toEqual([1, 2, 3]);
  expect(new Set(first.map(entry => entry.author.person))).toEqual(new Set((await directory(home)).groups[0]!.members.map(entry => entry.id)));
  expect(await history(laptop, 3)).toEqual(first);
  expect(await history(tablet, 3)).toEqual(first);
  await tablet.stop();
  await post(laptop, 'during sleep');
  await post(home, 'also during sleep');
  const full = await history(home, 5);
  expect(full.map(entry => entry.seq)).toEqual([1, 2, 3, 4, 5]);
  const restarted = await daemon({ ...listen({ listen: false }), dir: tablet.dir });
  expect(await history(restarted, 5)).toEqual(full);
  expect(await history(laptop, 5)).toEqual(full);
  await json(home, 'group', 'remove', group.id, 'second');
  await untilAsync(async () => (await directory(restarted)).groups.length === 0);
  expect((await mail(restarted, 'group', 'post', group.id, '--text', 'late')).code).toBe(1);
  const file = globSync('**/tokens.json', { cwd: tablet.dir })[0]!;
  const token = JSON.parse(readFileSync(join(tablet.dir, file), 'utf8')).host;
  const { link } = await json<{ link: string }>(home, 'invite');
  const response = await fetch(`${new URL(link).origin}/mailbox/v1/events`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ events: [{ type: 'group', action: 'submit', invitation: 3, group: group.id, post: { ...first[0], id: `lt_${'a'.repeat(26)}` } }] }),
  });
  expect(await response.json()).toMatchObject({ results: [{ error: { code: 'not_member', status: 403 } }] });
  expect(await history(home, 5)).toEqual(full);
  await json(laptop, 'group', 'leave', group.id);
  await untilAsync(async () => (await directory(home)).groups[0]?.members.length === 1 || false);
}, 90_000);

describe('aio mail: two daemons on one machine', () => {
  it('routes incoming pair requests through letter channels without a second inbox notice', async () => {
    const raw = { ...listen().raw, rules: [{
      id: 'owner-letters', on: ['letter'], steps: [
        { target: { kind: 'inbox' }, standing: 'observe' },
        { target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'owner-dm' }, standing: 'observe' },
      ],
    }] };
    const host = await daemon({ raw });
    const peer = await daemon(listen());
    await mail(peer, 'name', 'Maple');
    const invite = await json<{ link: string }>(host, 'invite');
    const joined = await json<{ request: string }>(peer, 'join', invite.link);
    await until(() => host.chat.sent.length > 0);
    expect(host.chat.sent).toHaveLength(1);
    expect(host.chat.sent[0]!.route.conversationId).toBe('owner-dm');
    expect(host.chat.sent[0]!.msg.text).toContain('Pair request (draft mode) from Maple');
    expect((await (await host.client()).noticesRead({})).notices).toHaveLength(0);
    await host.stop();
    const restarted = await daemon({ raw, dir: host.dir });
    expect((await mail(restarted, 'decline', joined.request)).code).toBe(0);
    expect(restarted.chat.sent).toHaveLength(0);
  });

  it('pair by invite link and one approve; a letter from the CLI; the receiver drafts in the pal session; the reply goes out with one command', async () => {
    const a = await daemon(listen());
    const b = await daemon(listen());
    const { aSeesB, bSeesA } = await pair(a, b, ['Alice', 'Bob']);
    expect([aSeesB, bSeesA]).toEqual(['bob', 'alice']);

    const sent = await json<{ letters: { id: string; to: string; state: string }[] }>(a, 'send', 'bob', '--subject', 'When does 2.4 ship?', '--text', 'Our docs freeze depends on it.');
    const id = sent.letters[0]!.id;
    expect(sent.letters).toEqual([{ id, to: 'bob', state: 'queued' }]);

    // B's mode for Alice is draft: a turn in mailbox:alice answers; the draft waits for B's owner.
    const draft = await json<{ type: string; id: string; draft: string }>(b, 'wait', '--timeout', '15');
    expect(draft).toMatchObject({ type: 'draft', id });
    expect(draft.draft).toMatch(/^echo: \[Letter from Alice · ask · thread "when-does-2-4-ship" · your answer goes to your owner as a draft for Alice\]/);
    const admitted = b.gw.hub.log.read('mailbox:alice', 0).filter((e) => e.body.t === 'input.admitted');
    expect(admitted).toHaveLength(1);
    expect(admitted[0]!.body).toMatchObject({ input: { origin: { kind: 'agent', principal: { id: 'mailbox:alice', labels: ['agent'] } } } });
    // The sender's thread shows the receiver's state.
    await untilAsync(async () => (await read(a, 'when-does-2-4-ship')).find((l) => l.id === id && l.state === 'draft'));

    // One command sends it as is.
    const r = await mail(b, 'reply', id, '--send');
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toBe(`sent the reply to ${id} (answered)\n`);
    expect((await mail(b, 'list', '--waiting')).out).toBe('nothing waits for you\n');

    // A: its letter is answered, and the reply is in the thread (kept as context: increment 2 has no writing session to wake).
    const thread = await untilAsync(async () => {
      const ls = await read(a, 'when-does-2-4-ship');
      return ls.some((l) => l.id === id && l.state === 'answered') && ls.some((l) => l.dir === 'in' && l.kind === 'reply' && l.inReplyTo === id && l.state === 'context') ? ls : undefined;
    });
    expect(thread.find((l) => l.kind === 'reply')!.body).toBe(draft.draft);
    // Sending the same draft again changes nothing.
    expect((await mail(b, 'reply', id, '--send')).code).toBe(1);
    expect((await read(b, id)).filter((l) => l.dir === 'out')).toHaveLength(1);
  }, 60_000);

  it('a side that does not listen gets its letters by polling only', async () => {
    const a = await daemon(listen());
    const b = await daemon(listen({ listen: false }));
    await pair(a, b, ['Alice', 'Carol']);
    // Carol has no address: Alice cannot push, Carol's poll takes the letter.
    const pals = await json<{ pals: { id: string; reachable: boolean }[] }>(a, 'pals');
    expect(pals.pals[0]!.id).toBe('carol');
    const sent = await json<{ letters: { id: string }[] }>(a, 'send', 'carol', '--kind', 'note', '--subject', 'Freeze moved', '--text', 'To 12-10.');
    const id = sent.letters[0]!.id;
    const got = await untilAsync(async () => (await read(b, 'freeze-moved')).find((l) => l.id === id && l.state === 'context'));
    expect(got).toMatchObject({ dir: 'in', kind: 'note', body: 'To 12-10.' });
    // A note is context in every mode: no turn.
    expect(b.gw.hub.log.read('mailbox:alice', 0).filter((e) => e.body.t === 'turn.started')).toHaveLength(0);
    await untilAsync(async () => (await read(a, 'freeze-moved')).find((l) => l.id === id && l.state === 'context'));
  }, 60_000);

  it('a receiver down while the letter is sent gets it once it starts again, once #MB-4', async () => {
    const a = await daemon(listen());
    const b1 = await daemon(listen());
    await pair(a, b1, ['Alice', 'Bob']);
    const dir = b1.dir;
    await b1.stop();
    const sent = await json<{ letters: { id: string }[] }>(a, 'send', 'bob', '--subject', 'Are you there?', '--text', 'ping');
    const id = sent.letters[0]!.id;
    // The push fails and is retried; the letter waits in A's outbox.
    await new Promise((r) => setTimeout(r, 300));
    expect((await read(a, 'are-you-there')).find((l) => l.id === id)!.state).toBe('queued');
    const b = await daemon({ ...listen(), dir });
    const draft = await json<{ type: string; id: string }>(b, 'wait', '--timeout', '20');
    expect(draft).toMatchObject({ type: 'draft', id });
    expect(b.gw.hub.log.read('mailbox:alice', 0).filter((e) => e.body.t === 'input.admitted')).toHaveLength(1);
    await untilAsync(async () => (await read(a, 'are-you-there')).find((l) => l.id === id && l.state === 'draft'));
  }, 60_000);

  it('a crash between the store and the placing: the row left received is placed once at the restart; the resend is a duplicate #MB-4', async () => {
    const a = await daemon(listen());
    const b1 = await daemon(listen());
    await pair(a, b1, ['Alice', 'Bob']);
    const dir = b1.dir;
    await b1.stop();
    const sent = await json<{ letters: { id: string }[] }>(a, 'send', 'bob', '--subject', 'Crash window', '--text', 'committed, not placed');
    const id = sent.letters[0]!.id;
    const out = (await read(a, 'crash-window')).find((l) => l.id === id)!;
    // What B's store held when it died: the row committed `received` (the push was answered delivered), never placed.
    const db = new DatabaseSync(join(dir, 'log.sqlite'));
    const store = new MailboxStore(db);
    const t = Date.now();
    store.putLetter({ pal: 'alice', id, dir: 'in', kind: 'ask', thread: out.thread, subject: out.subject, body: out.body, inReplyTo: null, hop: 1, chain: 'c_crash', sentAt: t, agent: null, phase: 'received', state: 'delivered', mode: 'draft', inputId: null, session: null, draft: null, at: t, updatedAt: t });
    db.close();
    const b = await daemon({ ...listen(), dir });
    const draft = await json<{ type: string; id: string }>(b, 'wait', '--timeout', '20');
    expect(draft).toMatchObject({ type: 'draft', id });
    // A's outbox still had it: B's poll (or A's push) brings it again, answered duplicate and acked; one input, one turn.
    await untilAsync(async () => (await read(a, 'crash-window')).find((l) => l.id === id && l.state !== 'queued'));
    await new Promise((r) => setTimeout(r, 300));
    const log = b.gw.hub.log.read('mailbox:alice', 0);
    expect(log.filter((e) => e.body.t === 'input.admitted')).toHaveLength(1);
    expect(log.filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    expect((await read(b, id)).filter((l) => l.dir === 'in')).toHaveLength(1);
  }, 60_000);
});

describe('the agents\' mailbox tools: two daemons on one machine', () => {
  it('an owner turn\'s agent lists its pals and writes with mailbox_send; the other owner sends the draft; the same agent reads the answer with mailbox_thread #MB-7 #CF-6', async () => {
    const holder: { a?: World } = {};
    const calls: Record<string, { isError: boolean; text: string }> = {};
    const tools = ['mailbox_pals', 'mailbox_thread', 'mailbox_send'];
    const a = await daemon({
      raw: { ...listen().raw, agents: { chat: { harness: 'claude-code', tools } }, defaultAgent: 'chat' },
      script: async (t) => {
        const said = t.inputs.map((i) => (i.content[0] as { text?: string }).text ?? '').join(' ');
        const mcp = holder.a!.harness.sessions.filter((s) => !s.args.sessionKey.startsWith('mailbox:')).at(-1)!.args.mcp;
        if (said === 'list') calls.list = { isError: false, text: JSON.stringify(await mcpTools(mcp)) };
        if (said === 'write') {
          calls.pals = await mcpCall(mcp, 'mailbox_pals', {}, 'c_pals');
          calls.send = await mcpCall(mcp, 'mailbox_send', { to: 'bob', kind: 'ask', subject: 'Review on Monday?', body: 'Can your side review the draft on Monday?' }, 'c_send');
        }
        if (said === 'read') calls.read = await mcpCall(mcp, 'mailbox_thread', { thread: 'review-on-monday' }, 'c_read');
        t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
      },
    });
    holder.a = a;
    const b = await daemon(listen());
    const owner = { channelUserId: 'alice', evidence: 'platform_signed' as const };
    // Before any pairing the mailbox is off: its tools are not offered.
    await a.chat.inject({ sender: owner, text: 'list' });
    await untilAsync(async () => calls.list);
    expect(JSON.parse(calls.list!.text)).toEqual([]);
    await pair(a, b, ['Alice', 'Bob']);

    await a.chat.inject({ sender: owner, text: 'write' });
    await untilAsync(async () => calls.send);
    expect(calls.pals!.isError).toBe(false);
    expect(JSON.parse(calls.pals!.text).pals.map((p: { id: string }) => p.id)).toEqual(['bob']);
    expect(calls.send!.isError).toBe(false);
    const id = (JSON.parse(calls.send!.text) as { letters: { id: string; state: string }[] }).letters[0]!.id;
    expect(JSON.parse(calls.send!.text).letters).toEqual([{ id, to: 'bob', state: 'queued' }]);

    // B's agent drafts in mailbox:alice; B's owner sends it as is.
    const draft = await json<{ type: string; id: string; draft: string }>(b, 'wait', '--timeout', '15');
    expect(draft).toMatchObject({ type: 'draft', id });
    expect(draft.draft).toContain("[Letter from Alice's agent (chat) · ask");
    expect((await mail(b, 'reply', id, '--send')).code).toBe(0);
    await untilAsync(async () => (await read(a, 'review-on-monday')).find((l) => l.dir === 'in' && l.kind === 'reply'));

    await a.chat.inject({ sender: owner, text: 'read' });
    await untilAsync(async () => calls.read);
    const letters = (JSON.parse(calls.read!.text) as { letters: { dir: string; kind: string; body: string }[] }).letters;
    expect(letters.map((l) => [l.dir, l.kind])).toEqual([
      ['out', 'ask'],
      ['in', 'reply'],
    ]);
    expect(letters[1]!.body).toBe(draft.draft);
  }, 60_000);
});
