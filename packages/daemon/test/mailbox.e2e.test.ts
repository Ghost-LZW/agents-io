import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { type Mailbox, mailAsk, mailStream, MailboxStore, type Group, type Post, type WatchEvent } from '@agents-io/channel-mailbox';
import { ModuleRegistry } from '@agents-io/kernel';
import type { KernelContext, ModuleManifest } from '@agents-io/protocol';
import { builtinModules } from '../src/bundle.js';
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

it('group profiles change permissions but never identity; drafts and agent chains use the home log #MB-1 #MB-2 #MB-8 #IN-8', async () => {
  const start = (agent: string) => daemon({
    harnessOptions: { fixedProfile: true, caps: { resume: true } },
    raw: { ...listen().raw, policy: { owners: ['fake:alice'], loopGuard: { maxHops: 4 } }, agents: { [agent]: { harness: 'claude-code', profile: 'bypass' } }, defaultAgent: agent },
    script: async turn => { turn.emit({ t: 'text.snapshot', text: `reply from ${agent}`, final: true }, { audience: 'answer' }); },
  });
  const home = await start('one');
  const peer = await start('two');
  const { aSeesB } = await pair(home, peer, ['First', 'Second']);
  const { group } = await json<{ group: Group }>(home, 'group', 'create', 'Chat');
  const id = group.id;
  const log = () => home.gw.hub.log.read(`group:one:${id}`, 0);
  const history = async (count: number) => untilAsync(async () => {
    const { posts } = await json<{ posts: Post[] }>(home, 'group', 'read', id);
    return posts.length >= count && posts;
  });
  await json(home, 'group', 'add', id, aSeesB);
  await json(peer, 'wait', '--timeout', '5');
  await json(peer, 'group', 'join', id);
  const roster = (world: World, count: number) => untilAsync(async () => (await json<{ groups: Group[] }>(world, 'group', 'list')).groups[0]?.members.length === count);
  await roster(peer, 2);
  expect((await mail(home, 'group', 'add-agent', id, 'two')).code).toBe(1);
  await json(home, 'group', 'add-agent', id, 'one');
  await json(home, 'group', 'set', id, 'one', '--sender', group.home, '--profile', 'bypass');
  await json(home, 'group', 'post', id, '--text', 'hello');
  expect((await history(2))[1]).toMatchObject({ author: { person: group.home, agent: 'one' }, hop: 2, text: 'reply from one' });
  await json(peer, 'group', 'post', id, '--text', 'question');
  const draft = await json<{ id: string }>(home, 'wait', '--timeout', '5');
  expect(draft).toMatchObject({ type: 'group.draft', agent: 'one', draft: 'reply from one' });
  expect(await history(3)).toHaveLength(3);
  expect(log().flatMap(({ body }) => body.t === 'turn.started' ? [body.run?.profile] : [])).toEqual(['bypass', 'restricted']);
  expect(log().filter(({ body }) => body.t === 'input.admitted').map(event => event.body)).toMatchObject([1, 2].map(() => ({ input: { origin: { kind: 'agent', principal: { labels: ['agent'] } } } })));
  await json(home, 'decide', draft.id, 'send');
  expect((await history(4))[3]).toMatchObject({ author: { agent: 'one' }, hop: 2 });
  await json(peer, 'group', 'add-agent', id, 'two');
  await roster(peer, 4);
  await json(home, 'group', 'set', id, 'one', '--mode', 'answer');
  await json(peer, 'group', 'set', id, 'two', '--mode', 'answer');
  await json(peer, 'group', 'set', id, 'two', '--sender', group.home, '--mode', 'context');
  const notices: WatchEvent[] = [];
  const controller = new AbortController();
  const stream = mailStream(home.config.socketPath, { op: 'watch', after: 'w_0' }, controller.signal, value => { notices.push(value as WatchEvent); return true; });
  try {
    await json(home, 'group', 'post', id, '--text', 'go');
    const chain = (await history(9)).slice(4);
    expect(chain.map(post => post.author.agent)).toEqual([undefined, 'one', 'two', 'one', 'two']);
    expect(chain.map(post => post.hop)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(chain.map(post => post.chain)).size).toBe(1);
    await until(() => notices.some(event => event.type === 'group.limit' && event.reason === 'hops'));
    expect(await history(9)).toHaveLength(9);
  } finally {
    controller.abort();
    await stream;
  }
}, 30_000);

it('a group role answers in its holder and follows handover #SI-12 #MB-1 #MB-2 #MB-8', async () => {
  let kernel!: KernelContext;
  const probe: ModuleManifest<undefined> = { id: 'probe', kind: 'feature', setup: context => ((kernel = context), {}) };
  const host = await daemon({
    ...listen(),
    moduleRegistry: new ModuleRegistry([...builtinModules.modules, probe]),
    script: async turn => {
      const text = turn.inputs.some(input => input.channelContext.group) ? 'group answer' : 'private answer';
      turn.emit({ t: 'text.snapshot', text, final: true }, { audience: 'answer' });
    },
  });
  const owner = await host.client();
  const label = '发布 lead';
  const agent = `role:${label}`;
  for (const sessionKey of ['first', 'next']) await owner.createSession({ sessionKey });
  await owner.setSessionRole('first', label);
  await owner.setSessionRole('next', label);
  const holder = host.gw.roleHolder(label)!;
  expect(kernel.sessions.roleHolder(label)).toBe(holder);
  expect(kernel.sessions.roles()).toEqual([{ label, machine: host.gw.placement(holder).machine }]);
  await owner.setSessionRole('next', null);
  const { group } = await json<{ group: Group }>(host, 'group', 'create', 'Team');
  const id = group.id;
  await json(host, 'group', 'add-agent', id, agent);
  await json(host, 'group', 'set', id, agent, '--sender', group.home, '--profile', 'bypass');
  const log = (key: string) => host.gw.hub.log.read(key, 0);
  const ask = async (key: string, index: number) => {
    const { post } = await json<{ post: Post }>(host, 'group', 'post', id, '--text', `@${label} question ${index}`);
    expect(post.mentions).toEqual([`${group.home}:${agent}`]);
    await until(() => log(key).some(({ body }) => body.t === 'input.admitted' && body.input?.channelContext.post === post.id));
    const reply = await untilAsync(async () => (await json<{ posts: Post[] }>(host, 'group', 'read', id)).posts[index]);
    expect(reply).toMatchObject({ text: 'group answer', replyTo: post.id, author: { agent, daemon: group.home }, chain: post.chain, hop: 2 });
    expect(log(key).some(({ body }) => body.t === 'turn.started' && body.run?.profile === 'bypass')).toBe(true);
  };
  await ask('first', 1);
  await owner.input('first', 'private', 'queue', 'private-input');
  await until(() => log('first').some(({ body }) => body.t === 'text.snapshot' && body.text === 'private answer'));
  await owner.roleHandover({ role: label, to: 'next' });
  expect(kernel.sessions.roleHolder(label)).toBe('next');
  await ask('next', 3);
  expect(log('first').filter(({ body }) => body.t === 'input.admitted' && body.input?.channelContext.group === id)).toHaveLength(1);
  expect(log(`group:${agent}:${id}`)).toEqual([]);
}, 30_000);

it('downloads a group attachment only on explicit in-scope MCP calls #MB-7', async () => {
  let kernel!: KernelContext;
  const probe: ModuleManifest<undefined> = { id: 'probe', kind: 'feature', setup: context => ((kernel = context), {}) };
  const calls: Record<string, Awaited<ReturnType<typeof mcpCall>>> = {};
  let contents = '';
  const host: World = await daemon({
    raw: { ...listen().raw, agents: { chat: { harness: 'claude-code', tools: ['mailbox_file'] } }, defaultAgent: 'chat' },
    moduleRegistry: new ModuleRegistry([...builtinModules.modules, probe]),
    script: async () => {
      const mcp = host.harness.sessions.at(-1)!.args.mcp;
      calls.other = await mcpCall(mcp, 'mailbox_file', { post: secret, mode: 'text' }, 'other');
      calls.preview = await mcpCall(mcp, 'mailbox_file', { post, mode: 'text' }, 'preview');
      calls.copy = await mcpCall(mcp, 'mailbox_file', { post, mode: 'download' }, 'copy');
      if (!calls.copy.isError) contents = readFileSync(JSON.parse(calls.copy.text).hostPath, 'utf8');
    },
  });
  const { group } = await json<{ group: Group }>(host, 'group', 'create', 'Team');
  const { group: other } = await json<{ group: Group }>(host, 'group', 'create', 'Private');
  await json(host, 'group', 'add-agent', group.id, 'chat');
  const { core } = kernel.channelFor({ channel: 'mailbox', account: 'me' }) as unknown as { core: Mailbox };
  const attach = (room: string, text: string) => {
    const bytes = Buffer.from(text);
    const id = randomBytes(16).toString('hex');
    core.groups.putFile(room, id, 0, bytes.toString('base64'));
    const result = core.groups.post(room, { text: '@chat read', file: {
      id, name: 'note.txt', mime: 'text/plain', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    } });
    if (!('post' in result)) throw new Error('expected a local post');
    return result.post.id;
  };
  const secret = attach(other.id, 'not shared');
  const post = attach(group.id, '共享内容');
  await until(() => host.gw.hub.log.read(`group:chat:${group.id}`, 0).some(event => event.body.t === 'turn.completed'));
  expect(calls.other?.isError).toBe(true);
  expect(JSON.parse(calls.preview!.text)).toMatchObject({ text: '共享内容', untrusted: true });
  expect(contents).toBe('共享内容');
  await until(() => !existsSync(JSON.parse(calls.copy!.text).hostPath));
});

it('group MCP tools stay in the group; a silent turn posts nothing #MB-1 #MB-2 #MB-7', async () => {
  const calls: Record<string, Awaited<ReturnType<typeof mcpCall>>> = {};
  const tools = ['mailbox_pals', 'mailbox_thread', 'mailbox_send'];
  const host: World = await daemon({
    raw: { ...listen().raw, agents: { chat: { harness: 'claude-code', tools } }, defaultAgent: 'chat' },
    script: async () => {
      const mcp = host.harness.sessions.at(-1)!.args.mcp;
      calls.directory = await mcpCall(mcp, 'mailbox_pals', {}, 'directory');
      calls.thread = await mcpCall(mcp, 'mailbox_thread', { thread: `group:${group.id}` }, 'thread');
      calls.other = await mcpCall(mcp, 'mailbox_thread', { thread: `group:${other.id}` }, 'other');
      calls.write = await mcpCall(mcp, 'mailbox_send', { to: 'peer', subject: 'no', body: 'no' }, 'write');
    },
  });
  const { group } = await json<{ group: Group }>(host, 'group', 'create', 'Team');
  const { group: other } = await json<{ group: Group }>(host, 'group', 'create', 'Private');
  await json(host, 'group', 'add-agent', group.id, 'chat', '--listen', 'mention');
  await json(host, 'group', 'set', group.id, 'chat', '--profile', 'bypass');
  await json(host, 'group', 'post', group.id, '--text', '@chat hello');
  await until(() => host.gw.hub.log.read(`group:chat:${group.id}`, 0).some(event => event.body.t === 'turn.completed'));
  expect(JSON.parse(calls.directory!.text).members).toHaveLength(2);
  expect(JSON.parse(calls.thread!.text).posts).toMatchObject([{ text: '@chat hello' }]);
  expect(calls.other!.isError).toBe(true);
  expect(calls.write!.text).toContain('only a turn your owner started');
  expect((await json<{ posts: Post[] }>(host, 'group', 'read', group.id)).posts).toHaveLength(1);
  expect(await mailAsk(host.config.socketPath, { op: 'waiting' })).toMatchObject({ ok: true, value: { items: [] } });
});

it('a group reports the kernel pair limit even for a new chain #IN-8 #MB-1', async () => {
  const host = await daemon({ raw: { ...listen().raw, policy: { owners: ['fake:alice'], loopGuard: { pair: { maxTurns: 1 } } } } });
  const { group } = await json<{ group: Group }>(host, 'group', 'create', 'Chat');
  await json(host, 'group', 'add-agent', group.id, 'default');
  await json(host, 'group', 'post', group.id, '--text', 'once');
  await json(host, 'wait', '--timeout', '5');
  await json(host, 'group', 'post', group.id, '--text', 'again');
  const events: WatchEvent[] = [];
  const signal = AbortSignal.timeout(3000);
  await mailStream(host.config.socketPath, { op: 'watch', after: 'w_0' }, signal, value => {
    const event = value as WatchEvent;
    events.push(event);
    return event.type !== 'group.limit';
  });
  expect(events.at(-1)).toMatchObject({ type: 'group.limit', reason: 'pair', group: group.id });
  expect(host.gw.hub.log.read(`group:default:${group.id}`, 0).filter(({ body }) => body.t === 'turn.started')).toHaveLength(1);
});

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
