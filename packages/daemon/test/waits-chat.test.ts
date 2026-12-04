import { describe, expect, it } from 'vitest';
import type { BodyOf, TurnContext } from '@agents-io/protocol';
import type { FakeTurnScript } from '@agents-io/testkit';
import { formatNotice } from '../src/wait-format.js';
import { cli } from './cli-helpers.js';
import { daemon, until, type World } from './helpers.js';

/*
 * Waits, increment 2 (docs/design/waited-on §14): lark-only, complete, with the fake channel in
 * the owner's DM. `/run` and `/waits` in a chat, the child's turn mirrored on the person's route,
 * one end line, digest lines with Stop notices, a waited child's question asked of its person
 * (WN-6), `aio answer`, `aio wait` exiting 10.
 */

const AGENTS = { exec: { harness: 'claude-code', mode: 'task' }, chat: { harness: 'claude-code' } };
const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
const bob = { channelUserId: 'bob', evidence: 'platform_signed' as const };
const dm = { id: 'dm-alice', kind: 'dm' as const };
const DM = { channel: 'fake', account: 'default', conversationId: 'dm-alice' };

/** Echoes; on `ask` asks which branch first and answers with the choice; on `hold` waits for an interrupt. */
const script: FakeTurnScript = async (t) => {
  const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  if (text.includes('ask')) {
    t.emit({ t: 'request.opened', requestId: 'q1', kind: 'question', title: 'Which branch?', risk: {}, questions: [{ id: 'b', text: 'Rebase onto which branch?', options: [{ label: 'main' }, { label: 'release' }] }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
    const d = await t.waitDecision('q1');
    t.emit({ t: 'text.snapshot', text: `rebased: ${d.kind === 'answer' ? JSON.stringify(d.answers) : d.kind}`, final: true }, { audience: 'answer' });
    return;
  }
  if (text.includes('hold')) await new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true }));
  t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
};

const world = (raw: Record<string, unknown> = {}) => daemon({ raw: { agents: AGENTS, ...raw }, script });

/** What was sent on the DM: each message as it reads now. */
const onDm = (w: World) => w.chat.sent.filter((s) => s.route.conversationId === 'dm-alice').map((s) => ({ op: s.op.operationId, text: s.edits.at(-1)?.text ?? s.msg.text, actions: s.msg.actions }));

const say = (w: World, text: string, sender = alice) => w.chat.inject({ sender, conversation: dm, text });
const click = (w: World, actionId: string, sender = alice) => w.chat.inject({ sender, conversation: dm, content: [{ type: 'event', name: 'action', data: { actionId } }] });

describe('/run and /waits in a chat (WN-1 chat path, WN-7, WN-8 chat)', () => {
  it('/run <agent> <text>: a run with a person wait on this chat; its card here, one end line, then /waits shows the notice and marks it read #WN-1 #WN-7 #WN-8', async () => {
    const w = await world();
    await say(w, '/run');
    await until(() => onDm(w).some((m) => m.text === 'Usage: /run <agent> <what to do>. Task agents: exec'));
    await say(w, '/run chat hello');
    await until(() => onDm(w).some((m) => m.text === 'No task agent chat. Task agents: exec'));

    await say(w, '/run exec fix the flaky test');
    const started = await until(() => onDm(w).find((m) => m.text.startsWith('Started exec as run '))?.text);
    const runId = /run (r_[0-9a-f]+)/.exec(started)![1]!;
    expect(w.gw.waits.dispatcher.list({ child: `run:${runId}` })).toEqual([expect.objectContaining({ id: `wt_run_${runId}`, waiter: { person: 'fake:alice', route: DM }, until: 'end', madeBy: 'run.start' })]);
    const endLine = `run:${runId} (exec) finished: completed. echo: fix the flaky test`;
    await until(() => onDm(w).some((m) => m.text === endLine));
    // The run's turn rendered here once (its card), the end line once.
    await until(() => w.gw.waits.dispatcher.list({ child: `run:${runId}` })[0]?.state === 'done');
    expect(onDm(w).filter((m) => m.text.includes('echo: fix the flaky test') && m.text !== endLine)).toHaveLength(1);
    expect(onDm(w).filter((m) => m.text === endLine)).toEqual([expect.objectContaining({ op: expect.stringMatching(new RegExp(`^wait:wt_run_${runId}:ended:run:${runId}:\\d+$`)) })]);

    await say(w, '/waits');
    const listed = await until(() => onDm(w).find((m) => m.text.startsWith('No active waits.'))?.text);
    expect(listed).toBe(`No active waits.\nUnread (1):\n${endLine}`);
    await say(w, '/waits');
    await until(() => onDm(w).some((m) => m.text === 'No active waits.\nNo unread notices.'));
  });

  it('a non-owner\'s /run and /waits are ordinary messages: nothing runs #WN-8', async () => {
    const w = await world();
    await say(w, '/run exec x', bob);
    await say(w, '/waits', bob);
    await say(w, 'hi');
    await until(() => onDm(w).some((m) => m.text.includes('echo: hi')));
    expect(w.gw.waits.dispatcher.list()).toEqual([]);
    expect(onDm(w).some((m) => m.text.startsWith('Started') || m.text.includes('waits'))).toBe(false);
  });

  it('a persistent session waited on with route owner: its next turn is mirrored on the owner\'s DM once, one end line, then the wait is done #WN-7', async () => {
    const w = await world();
    await say(w, 'hi');
    await until(() => onDm(w).some((m) => m.text.includes('echo: hi')));
    const c = await w.client();
    const wait = await c.waitAdd({ child: { sessionKey: 's' }, waiter: { person: 'me', route: 'owner' } });
    await c.input('s', 'hello there');
    const endLine = 's (chat) turn completed. echo: hello there';
    await until(() => onDm(w).some((m) => m.text === endLine));
    await until(() => w.gw.waits.dispatcher.registry.get(wait.id)?.state === 'done');
    expect(onDm(w).filter((m) => m.text.includes('echo: hello there') && m.text !== endLine)).toHaveLength(1);
    expect(w.gw.hub.log.read('s', 0).filter((e) => e.body.t === 'turn.delivery_added' && e.body.reason === 'mirror')).toHaveLength(1);
    expect(onDm(w).filter((m) => m.text === endLine)).toHaveLength(1);
  });

  it('a wait added while the session\'s turn runs covers that turn: mirrored on the DM at once, its end is the end line #WN-7', async () => {
    const w = await world();
    await say(w, 'hi');
    await until(() => onDm(w).some((m) => m.text.includes('echo: hi')));
    const c = await w.client();
    await c.input('s', 'hold on');
    await until(() => w.gw.hub.snapshot('s').turn);
    const wait = await c.waitAdd({ child: { sessionKey: 's' }, waiter: { person: 'me', route: 'owner' } });
    await until(() => w.gw.hub.log.read('s', 0).some((e) => e.body.t === 'turn.delivery_added' && e.body.reason === 'mirror'));
    await c.command({ type: 'interrupt', sessionKey: 's' });
    await until(() => onDm(w).some((m) => m.text.startsWith('s (chat) turn interrupted')));
    expect(w.gw.waits.dispatcher.registry.get(wait.id)).toMatchObject({ state: 'done' });
  });

  it('past waits.rate.perChild a digest line with Stop notices; a stranger\'s tap changes nothing, the owner\'s stops the wait; /waits resume and its Resume button #WN-7 #WN-8', async () => {
    const w = await world({ waits: { rate: { perChild: { count: 1, windowMs: 600_000 } } } });
    await say(w, 'hi');
    await until(() => onDm(w).some((m) => m.text.includes('echo: hi')));
    const c = await w.client();
    const wait = await c.waitAdd({ child: { sessionKey: 's' }, waiter: { person: 'me', route: 'owner' }, until: 'end' });
    await c.input('s', 'one');
    await until(() => w.gw.hub.log.read('s', 0).filter((e) => e.body.t === 'turn.completed').length === 1);
    await c.input('s', 'two');
    const digest = await until(() => onDm(w).find((m) => m.text.startsWith('s: more than 1 notices')));
    expect(digest.actions).toEqual([{ id: `wait:${wait.id}:stop`, label: 'Stop notices' }]);
    expect(digest.text).toContain(`/waits stop ${wait.id}`);
    expect(w.gw.hub.log.read('s', 0).filter((e) => e.body.t === 'turn.delivery_added' && e.body.reason === 'mirror')).toHaveLength(1);

    await click(w, `wait:${wait.id}:stop`, bob);
    await until(() => onDm(w).some((m) => m.text === `Wait ${wait.id} is not yours to stop.`));
    expect(w.gw.waits.dispatcher.registry.get(wait.id)?.state).toBe('active');
    await click(w, `wait:${wait.id}:stop`);
    await until(() => w.gw.waits.dispatcher.registry.get(wait.id)?.state === 'stopped');
    await until(() => onDm(w).some((m) => m.text.startsWith(`Stopped notices from s (${wait.id})`)));

    await say(w, '/waits');
    const listed = await until(() => onDm(w).find((m) => m.text.startsWith('No active waits.') && m.text.includes(wait.id)));
    expect(listed.actions).toEqual([{ id: `wait:${wait.id}:resume`, label: 'Resume s' }]);
    await click(w, `wait:${wait.id}:resume`);
    await until(() => w.gw.waits.dispatcher.registry.get(wait.id)?.state === 'active');
    await say(w, `/waits stop ${wait.id}`);
    await until(() => w.gw.waits.dispatcher.registry.get(wait.id)?.state === 'stopped');
    await say(w, `/waits resume ${wait.id}`);
    await until(() => w.gw.waits.dispatcher.registry.get(wait.id)?.state === 'active');
  });

  it('a Stop button on a wait that already ended says so and changes nothing #WN-8', async () => {
    const w = await world();
    await say(w, 'hi');
    await until(() => onDm(w).some((m) => m.text.includes('echo: hi')));
    const c = await w.client();
    const wait = await c.waitAdd({ child: { sessionKey: 's' } });
    await c.input('s', 'one');
    await until(() => w.gw.waits.dispatcher.registry.get(wait.id)?.state === 'done');
    await click(w, `wait:${wait.id}:stop`);
    await until(() => onDm(w).some((m) => m.text === `Wait ${wait.id} already ended.`));
    await say(w, `/waits stop ${wait.id}`);
    await until(() => onDm(w).filter((m) => m.text === `Wait ${wait.id} already ended.`).length === 2);
    expect(w.gw.waits.dispatcher.registry.get(wait.id)?.state).toBe('done');
    expect(onDm(w).some((m) => m.text.startsWith(`Stopped notices from s (${wait.id})`))).toBe(false);
  });
});

describe('a person who is not an owner (WN-8)', () => {
  it('waits on a session they may operate, in the feed only: no route of their own, and no wait on a session they may not operate #WN-8', async () => {
    const w = await world({ local: { principal: 'me', labels: [] } });
    const c = await w.client();
    await expect(c.waitAdd({ child: { sessionKey: 's' }, waiter: { person: 'me', route: DM } })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(c.waitAdd({ child: { sessionKey: 's' } })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(c.waitAdd({ child: { sessionKey: 's' }, waiter: { person: 'someone' } })).rejects.toMatchObject({ code: 'forbidden' });
    expect(w.gw.waits.dispatcher.list()).toEqual([]);
  });
});

describe('a waited child\'s question (WN-6 person, aio answer, aio wait 10)', () => {
  it('aio run --detach: the run is mirrored on the owner\'s DM, its question asked there (one card), aio wait exits 10 with how to answer, aio answer --choose resolves it, one end line #WN-6 #WN-7', async () => {
    const w = await world();
    await say(w, 'hi');
    await until(() => onDm(w).some((m) => m.text.includes('echo: hi')));
    const s = ['--socket', w.config.socketPath];
    expect((await cli(['run', ...s, '--agent', 'exec', '--run-id', 'rq', '--detach', '--', 'ask me'])).code).toBe(0);
    const needs = await cli(['wait', ...s, 'rq', '--timeout', '20s']);
    expect(needs.code).toBe(10);
    expect(needs.out).toBe('run:rq (exec) needs you: Rebase onto which branch?  1) main  2) release\n  aio answer run:rq q1 --choose 1   (or --text "…")\n');
    // Not denied for want of a person: asked of the person who waits (and the owners), on the DM.
    const opened = w.gw.hub.log.read('run:rq', 0).find((e) => e.body.t === 'request.opened')!.body as BodyOf<'request.opened'>;
    expect(opened.resolver).toEqual({ kind: 'human', principals: ['me', 'fake:alice'], routes: ['fake:default:dm-alice'] });
    const cards = () => onDm(w).filter((m) => m.op.includes(':question:q1'));
    await until(() => cards().length === 1);
    expect(cards()[0]!.text).toContain('Rebase onto which branch?');

    await expect(cli(['answer', ...s, 'rq', 'q1', '--choose', '3'])).rejects.toThrow('question 1: choose 1 to 2');
    const answered = await cli(['answer', ...s, 'rq', 'q1', '--choose', '1']);
    expect(answered).toMatchObject({ code: 0, err: 'answered q1 in run:rq\n' });
    const done = await cli(['wait', ...s, 'rq', '--timeout', '20s']);
    expect(done).toMatchObject({ code: 0, out: 'run:rq (exec) finished: completed. rebased: {"b":"main"}\n' });
    await until(() => onDm(w).some((m) => m.text === 'run:rq (exec) finished: completed. rebased: {"b":"main"}'));
    expect(cards()).toHaveLength(1);
    expect(onDm(w).filter((m) => m.text.startsWith('run:rq (exec) finished'))).toHaveLength(1);
    expect(w.gw.hub.log.read('run:rq', 0).find((e) => e.body.t === 'request.resolved')!.body).toMatchObject({ by: { kind: 'human', id: 'me' } });
    // Answered already: aio answer says so.
    expect((await cli(['answer', ...s, 'rq', 'q1', '--choose', '1'])).code).toBe(1);
  });

  it('/run whose child asks: the question card is on this chat once; a stranger\'s tap is not eligible, the owner\'s resolves it; then one end line #WN-6 #WN-7', async () => {
    const w = await world();
    await say(w, '/run exec ask me');
    const runId = /run (r_[0-9a-f]+)/.exec(await until(() => onDm(w).find((m) => m.text.startsWith('Started exec as run '))?.text))![1]!;
    const card = await until(() => onDm(w).find((m) => m.op.includes(':question:q1')));
    const code = /\/answer (ask:[A-Za-z0-9_-]+)/.exec(card.text)![1]!;
    const tap = (sender: typeof alice, n: string) => w.chat.inject({ id: `tap-${n}`, sender, conversation: dm, content: [{ type: 'event', name: 'action', data: { actionId: code, formValue: { q0_choice: '1' } } }] });
    await tap(bob, 'bob');
    await new Promise((r) => setTimeout(r, 50));
    expect(w.gw.hub.snapshot(`run:${runId}`).pendingRequests.map((r) => r.requestId)).toEqual(['q1']);
    await tap(alice, 'alice');
    const endLine = `run:${runId} (exec) finished: completed. rebased: {"b":"release"}`;
    await until(() => onDm(w).some((m) => m.text === endLine));
    expect(w.gw.hub.log.read(`run:${runId}`, 0).find((e) => e.body.t === 'request.resolved')!.body).toMatchObject({ by: { kind: 'human', id: 'fake:alice' } });
    expect(onDm(w).filter((m) => m.op.includes(':question:q1'))).toHaveLength(1);
    // The feed has the question and the end, one row each.
    expect(w.gw.waits.dispatcher.registry.notices('fake:alice', { all: true }).map((n) => n.event)).toEqual(['needs_you', 'finished']);
  });

  it('aio wait prints how to answer only when the waiter may (answerable); a question asked of someone else points to its card #WN-6', () => {
    const notice = (answerable: boolean) => ({
      seq: 1, at: 0, wait: 'wt_x', eventId: 'needs_you:run:r1:q1', event: 'needs_you' as const, child: 'run:r1', final: false, read: false,
      block: { event: 'agent.needs_you' as const, wait: 'wt_x', child: { sessionKey: 'run:r1', agent: 'exec' }, request: { requestId: 'q1', kind: 'tool_approval', title: 'Run the tests?', answerable } },
    });
    expect(formatNotice(notice(true))).toBe('run:r1 (exec) needs you: Run the tests?\n  aio answer run:r1 q1 --allow | --deny [why]');
    expect(formatNotice(notice(false))).toBe('run:r1 (exec) needs you: Run the tests?\n  (asked of someone else: answered on its card where it was asked)');
  });

  it('the waits step changes only a question the policy denied for want of a person; with a feed-only waiter it is asked with no route (aio answer) #WN-6', async () => {
    const w = await world();
    const c = await w.client();
    const req = (kind: 'question' | 'tool_approval') => ({ t: 'request.opened', requestId: 'r', kind, title: 't', risk: {}, allowedDecisions: [], allowAlways: false, defaultDeny: true }) as BodyOf<'request.opened'>;
    const ctx = { sessionKey: 's' } as TurnContext;
    const deny = { kind: 'auto' as const, decision: { kind: 'deny' as const, message: 'No reachable person can answer this question.' } };
    expect(w.gw.waits.resolveStep(req('question'), ctx, deny)).toBe(deny);
    await c.waitAdd({ child: { sessionKey: 's' }, waiter: { person: 'me', route: 'none' } });
    expect(w.gw.waits.resolveStep(req('question'), ctx, deny)).toEqual({ kind: 'human', principals: ['me', 'fake:alice'], routes: [] });
    // A tool approval, a restricted profile's deny, any other answer: unchanged.
    expect(w.gw.waits.resolveStep(req('tool_approval'), ctx, deny)).toBe(deny);
    const allow = { kind: 'auto' as const, decision: { kind: 'allow_once' as const } };
    expect(w.gw.waits.resolveStep(req('question'), ctx, allow)).toBe(allow);
  });
});
