import { describe, expect, it } from 'vitest';
import type { BodyOf } from '@agents-io/protocol';
import { alwaysNote, callOf } from '../src/always.js';
import { titleFrom } from '../src/xm-hub.js';
import { until } from './helpers.js';
import { A, B, ccWorld, chat, done, log, passing, settle, timing, world, type XmEvent } from './xm-hub-helpers.js';

/*
 * The xm hub provider's own behavior with a harness shaped like Claude Code's adapter
 * (`cc-harness.ts`), and the session list: "always", a replay cut short, the list for sessions
 * nobody subscribes to, deltas held to go out together, automatic titles, steering.
 */

const durable = (es: XmEvent[]) => es.filter((e) => !passing(e));
const idle = (hub: { session(to: string, s?: string): XmEvent[] }, session: string) => until(() => hub.session(A, session).at(-1)?.body.state === 'idle');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('xm hub provider: with a Claude Code shaped harness', () => {
  it('"always" from a hub client: the harness is told allow once (none of the CLI\'s own suggestions applied), the log records always; the same call again in the session runs without asking; another call, or the same in another session, is asked', async () => {
    const { w, hub, harness } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'run make test' });
    const first = await hub.got(A, 'request.opened');
    const firstId = first.body.requestId as string;
    await hub.ask(A, 'session.resolve', { session, requestId: firstId, decision: { kind: 'allow_session' } });
    await hub.got(A, 'turn.completed');
    expect(harness.decisions.get(firstId)).toEqual({ kind: 'allow_once' });
    expect(log(w, session).find((e) => e.body.t === 'request.resolved' && e.body.requestId === firstId)!.body).toMatchObject({ decision: { kind: 'allow_session' }, by: { kind: 'human', id: 'external:xm-hub' } });
    expect(hub.session(A).find((e) => e.body.t === 'request.resolved')!.body).toMatchObject({ decision: { kind: 'allow_session' } });

    // The same command again in this session: allowed without asking anyone.
    await idle(hub, session);
    await hub.ask(A, 'session.input', { session, inputId: 'm-2', text: 'run make test' });
    await hub.got(A, 'turn.completed', 2);
    const again = hub.session(A, session).filter((e) => e.body.t === 'request.resolved')[1]!;
    expect(again.body).toMatchObject({ decision: { kind: 'allow_once' }, by: { kind: 'auto' } });
    expect(harness.decisions.get(again.body.requestId as string)).toEqual({ kind: 'allow_once' });

    // Another command: asked.
    await idle(hub, session);
    await hub.ask(A, 'session.input', { session, inputId: 'm-3', text: 'run make clean' });
    const other = await hub.got(A, 'request.opened', 3);
    await settle();
    expect(hub.session(A).some((e) => e.body.t === 'request.resolved' && e.body.requestId === other.body.requestId)).toBe(false);
    await hub.ask(A, 'session.resolve', { session, requestId: other.body.requestId, decision: { kind: 'deny' } });
    await hub.got(A, 'turn.completed', 3);

    // The same command in another session: asked.
    const elsewhere = await chat(hub);
    await hub.ask(A, 'session.input', { session: elsewhere, inputId: 'm-4', text: 'run make test' });
    const asked = await until(() => hub.session(A, elsewhere).find((e) => e.body.t === 'request.opened'));
    expect(asked.body.allowedDecisions).toEqual(['allow_once', 'allow_session', 'deny']);
    await settle();
    expect(hub.session(A, elsewhere).some((e) => e.body.t === 'request.resolved')).toBe(false);
    await hub.ask(A, 'session.resolve', { session: elsewhere, requestId: asked.body.requestId, decision: { kind: 'allow_once' } });
    await until(() => hub.session(A, elsewhere).some((e) => e.body.t === 'turn.completed'));
  });

  it('"always" is kept in the daemon\'s log, and forgotten once the session\'s harness session is opened anew: the same call is asked again', async () => {
    const { w, hub, lines } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'run make test' });
    const first = await hub.got(A, 'request.opened');
    await hub.ask(A, 'session.resolve', { session, requestId: first.body.requestId, decision: { kind: 'allow_session' } });
    await hub.got(A, 'turn.completed');
    expect(lines.some((l) => l.includes(`"always" kept for the call of request ${String(first.body.requestId)} of session ${session} (Bash)`))).toBe(true);
    await idle(hub, session);
    await hub.ask(A, 'session.input', { session, inputId: 'm-2', text: 'run make test' });
    await hub.got(A, 'turn.completed', 2);
    const auto = hub.session(A, session).filter((e) => e.body.t === 'request.resolved')[1]!;
    expect(auto.body).toMatchObject({ by: { kind: 'auto' } });
    expect(lines.some((l) => l.includes(`request ${String(auto.body.requestId)} of session ${session} (Bash) allowed: a hub client answered "always"`))).toBe(true);

    // The session's harness session closes; the next turn opens another (a new generation in the log): asked again.
    await idle(hub, session);
    const generation = log(w, session).at(-1)!.generation;
    await w.gw.endSession(session, 'reset');
    await hub.ask(A, 'session.input', { session, inputId: 'm-3', text: 'run make test' });
    const asked = await hub.got(A, 'request.opened', 3);
    await settle();
    expect(log(w, session).at(-1)!.generation).toBeGreaterThan(generation);
    expect(hub.session(A, session).some((e) => e.body.t === 'request.resolved' && e.body.requestId === asked.body.requestId)).toBe(false);
    await hub.ask(A, 'session.resolve', { session, requestId: asked.body.requestId, decision: { kind: 'deny' } });
    await hub.got(A, 'turn.completed', 3);
  });

  it('a request whose harness does not say the tool and its input: "always" is allow once, the note says so, and the same request is asked again', async () => {
    const { hub, harness } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'opaque make test' });
    const first = await hub.got(A, 'request.opened');
    expect((first.body.resolver as { note: string }).note).toMatch(/^Always counts as allow once/);
    await hub.ask(A, 'session.resolve', { session, requestId: first.body.requestId, decision: { kind: 'allow_session' } });
    await hub.got(A, 'turn.completed');
    expect(harness.decisions.get(first.body.requestId as string)).toEqual({ kind: 'allow_once' });
    await idle(hub, session);
    await hub.ask(A, 'session.input', { session, inputId: 'm-2', text: 'opaque make test' });
    const again = await hub.got(A, 'request.opened', 2);
    await settle();
    expect(hub.session(A, session).some((e) => e.body.t === 'request.resolved' && e.body.requestId === again.body.requestId)).toBe(false);
    await hub.ask(A, 'session.resolve', { session, requestId: again.body.requestId, decision: { kind: 'allow_once' } });
    await hub.got(A, 'turn.completed', 2);
  });

  it('what a call is: Claude Code\'s tool and exact input but a shell command\'s prose description (keys in any order), Codex\'s command, directory and network host (not the ids of the turn); nothing else, and never a question', () => {
    const req = (kind: BodyOf<'request.opened'>['kind'], allowedDecisions = ['allow_once', 'allow_session', 'deny']): BodyOf<'request.opened'> => ({ t: 'request.opened', requestId: 'r', kind, title: 't', risk: {}, allowedDecisions, allowAlways: true, defaultDeny: false });
    const cc = callOf(req('tool_approval'), { toolName: 'Bash', input: { command: 'make test', description: 'Test' } })!;
    expect(cc).toEqual({ id: expect.any(String), tool: 'Bash' });
    expect(callOf(req('tool_approval'), { toolName: 'Bash', input: { description: 'Test', command: 'make test' }, suggestions: [] })!.id).toBe(cc.id);
    // The model words each call's description anew (a real run: "Create a.txt", then "Create a.txt again"): not part of the call.
    expect(callOf(req('tool_approval'), { toolName: 'Bash', input: { command: 'make test', description: 'Test again' } })!.id).toBe(cc.id);
    expect(callOf(req('tool_approval'), { toolName: 'Bash', input: { command: 'make test' } })!.id).toBe(cc.id);
    expect(callOf(req('tool_approval'), { toolName: 'Bash', input: { command: 'make test', description: 'Test', run_in_background: true } })!.id).not.toBe(cc.id);
    expect(callOf(req('tool_approval'), { toolName: 'Bash', input: { command: 'make test', description: 'Test', dangerouslyDisableSandbox: true } })!.id).not.toBe(cc.id);
    // Only a shell call's description is prose: an MCP tool's may be what it writes.
    const mcp = (d: string) => callOf(req('tool_approval'), { toolName: 'mcp__tracker__create_issue', input: { title: 'X', description: d } })!.id;
    expect(mcp('one')).not.toBe(mcp('two'));
    expect(callOf(req('tool_approval'), { toolName: 'Bash', input: { command: 'make test ', description: 'Test' } })!.id).not.toBe(cc.id);
    expect(callOf(req('file_change'), { toolName: 'Bash', input: { command: 'make test', description: 'Test' } })!.id).not.toBe(cc.id);
    const codex = (params: Record<string, unknown>) => ({ method: 'item/commandExecution/requestApproval', params: { threadId: 'th', turnId: 'tu', itemId: 'i1', startedAtMs: 1, environmentId: null, kind: 'exec', command: 'make test', cwd: '/w', ...params } });
    const cx = callOf(req('tool_approval'), codex({}))!;
    expect(cx.tool).toBe('command');
    expect(callOf(req('tool_approval'), codex({ turnId: 'tu2', itemId: 'i2', startedAtMs: 2 }))!.id).toBe(cx.id);
    expect(callOf(req('tool_approval'), codex({ cwd: '/w/sub' }))!.id).not.toBe(cx.id);
    expect(callOf(req('tool_approval'), codex({ networkApprovalContext: { host: 'example.com', protocol: 'https' } }))!.id).not.toBe(cx.id);
    expect(callOf(req('tool_approval'), codex({ command: null }))).toBeUndefined();
    expect(callOf(req('file_change'), { method: 'item/fileChange/requestApproval', params: { itemId: 'i1' } })).toBeUndefined();
    expect(callOf(req('tool_approval'), { request: 'approve' })).toBeUndefined();
    expect(callOf(req('tool_approval', ['allow_once', 'deny']), { toolName: 'Bash', input: { command: 'ls' } })).toBeUndefined();
    expect(callOf(req('question', ['answer', 'deny']), { toolName: 'AskUserQuestion', input: { questions: [] } })).toBeUndefined();
    // The line a client is shown fits a resolver's note (500 characters) whatever the tool's name.
    expect(alwaysNote({ id: 'x', tool: 'm'.repeat(80) }).length).toBeLessThanOrEqual(500);
  });

  it('an event over the hub\'s frame limit goes out under its own seq, live and in a replay: an answer, and a turn\'s error, cut short (what it means kept); one that is not text that makes it large as a too_large notice', async () => {
    const { w, hub, lines } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'huge' });
    await hub.got(A, 'turn.completed');
    await idle(hub, session);
    await hub.ask(A, 'session.input', { session, inputId: 'm-2', text: 'fail huge' });
    await hub.got(A, 'turn.completed', 2);
    await idle(hub, session);
    await hub.ask(A, 'session.input', { session, inputId: 'm-3', text: 'a big plan' });
    await hub.got(A, 'turn.completed', 3);
    await idle(hub, session);
    await settle();
    const logged = log(w, session);
    const seqOf = (t: string, n = 0) => logged.filter((e) => e.body.t === t)[n]!.seq;

    await hub.ask(B, 'session.subscribe', { session, fromSeq: 0 });
    await until(() => hub.session(B).length === durable(hub.session(A)).length);
    for (const to of [A, B]) {
      const got = hub.session(to);
      const answer = got.find((e) => e.seq === seqOf('text.snapshot') && e.body.t === 'text.snapshot')!;
      expect(String(answer.body.text)).toMatch(/^y+…\[truncated\]$/);
      expect(answer.body.final).toBe(true);
      const failed = got.find((e) => e.body.t === 'turn.completed' && e.body.status === 'failed')!;
      expect(failed.seq).toBe(logged.find((e) => e.body.t === 'turn.completed' && e.body.status === 'failed')!.seq);
      expect(failed.body).toMatchObject({ status: 'failed', error: { code: 'api_error', retryable: false } });
      expect(String((failed.body.error as { message: string }).message)).toMatch(/^API Error: z+…\[truncated\]$/);
      expect(got.find((e) => e.seq === seqOf('plan.updated'))!.body).toEqual({ t: 'notice', code: 'too_large', message: 'a plan.updated event too large to send was left out' });
    }
    expect(lines.some((l) => l.includes(`the plan.updated event at seq ${seqOf('plan.updated')} of session ${session} went out as a too_large notice`))).toBe(true);
    expect(lines.some((l) => l.includes('the turn.completed event at seq') && l.includes('went out with its text cut short'))).toBe(true);
  });

  it('a replay cut to replayMaxEvents says so: the answer carries from (the last event not sent) and truncated, and the events after from come; one not cut carries neither', async () => {
    const { hub } = await ccWorld({ plugin: { limits: { replayMaxEvents: 10 } } });
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'steps 12' });
    await hub.got(A, 'turn.completed');
    await idle(hub, session);
    await settle();
    const live = durable(hub.session(A));
    const fromSeq = live[2]!.seq;
    const after = live.filter((e) => e.seq > fromSeq);
    expect(after.length).toBeGreaterThan(20);
    const sent = after.slice(-10);
    expect(await hub.ask(B, 'session.subscribe', { session, fromSeq })).toEqual({ head: sent.at(-1)!.seq, from: after.at(-11)!.seq, truncated: true });
    await until(() => hub.session(B).length === 10);
    await settle();
    expect(hub.session(B)).toEqual(sent);

    const C = 'c3';
    expect(await hub.ask(C, 'session.subscribe', { session, fromSeq: after.at(-6)!.seq })).toEqual({ head: after.at(-1)!.seq });
  });

  it('live text deltas are held a moment and go out together (their text joined, in order, before the next event that is not one); of a step\'s progress only the latest goes; a passing event never carries a seq past the next durable one', async () => {
    const { hub } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'stream 20' });
    await hub.got(A, 'turn.completed');
    const events = hub.session(A);
    const step = events.findIndex((e) => e.body.t === 'item.started');
    const before = events.slice(0, step).filter((e) => e.body.t === 'text.delta' && e.body.stream === 'answer');
    expect(before.map((e) => e.body.delta).join('')).toBe(Array.from({ length: 20 }, (_, i) => `w${i} `).join(''));
    expect(before.length).toBeLessThan(20);
    const progress = events.filter((e) => e.body.t === 'item.progress');
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.length).toBeLessThan(5);
    expect(progress.at(-1)!.body).toMatchObject({ text: 'read 5/5' });
    expect(events.indexOf(progress.at(-1)!)).toBeLessThan(events.findIndex((e) => e.body.t === 'item.completed'));
    let head = 0;
    events.forEach((e, i) => {
      if (!passing(e)) return void (head = e.seq);
      expect(e.seq).toBeGreaterThanOrEqual(head);
      const next = events.slice(i + 1).find((x) => !passing(x));
      if (next) expect(e.seq).toBeLessThan(next.seq);
    });
  });

  it('with no window (passingMs 0) every delta goes at once', async () => {
    timing({ passingMs: 0 });
    const { hub } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'stream 5' });
    await hub.got(A, 'turn.completed');
    const events = hub.session(A);
    expect(events.slice(0, events.findIndex((e) => e.body.t === 'item.started')).filter((e) => e.body.t === 'text.delta' && e.body.stream === 'answer')).toHaveLength(5);
  });

  it('a message steered into a running turn (the CLI takes it between tool calls): admitted as a steer of that turn with the client\'s own id, no second turn, and the turn\'s answer has it', async () => {
    const { hub } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'a long task' });
    const step = await hub.got(A, 'item.started');
    expect(await hub.ask(A, 'session.input', { session, inputId: 'm-2', text: 'banana', mode: 'steer' })).toEqual({ inputId: 'm-2' });
    await hub.got(A, 'turn.completed');
    const events = hub.session(A);
    const steered = events.find((e) => e.body.t === 'input.admitted' && e.body.inputId === 'm-2')!;
    expect(steered.body).toEqual({ t: 'input.admitted', inputId: 'm-2', disposition: 'steer', input: { inputId: 'm-2', content: [{ type: 'text', text: 'banana' }] } });
    expect(steered.turnId).toBe(step.turnId);
    expect(events.filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    expect(events.findLast((e) => e.body.t === 'text.snapshot')!.body).toEqual({ t: 'text.snapshot', text: 'Done, and banana.', final: true });
    expect(JSON.stringify(events)).not.toContain('xm:');
  });
});

describe('xm hub provider: the session list', () => {
  it('a session nobody subscribes to is announced when it changes (a turn started from a chat channel), within the list\'s reading interval', async () => {
    timing({ listEveryMs: 100 });
    const { w, hub } = await world();
    const local = await w.client();
    await local.input('S1', 'into S1');
    await done(w, 'S1');
    await until(() => hub.lists().at(-1)?.find((s) => s.id === 'S1')?.state === 'idle');
    await local.input('S1', 'slow for the owner');
    await until(() => log(w, 'S1').filter((e) => e.body.t === 'turn.started').length === 2);
    await until(() => hub.lists().at(-1)?.find((s) => s.id === 'S1')?.state === 'running', 2000);
    expect(hub.session(A)).toEqual([]);
    await local.command({ type: 'interrupt', sessionKey: 'S1' });
    await done(w, 'S1', 2);
    await until(() => hub.lists().at(-1)?.find((s) => s.id === 'S1')?.state === 'idle', 2000);
  });

  it('a change of head alone (events no client is shown) is not announced; sessions.list still says the head', async () => {
    timing({ listEveryMs: 50 });
    const { w, hub } = await world();
    const session = await chat(hub);
    await wait(400);
    const n = hub.lists().length;
    const draft = { ts: Date.now(), level: 'debug' as const, audience: 'internal' as const, durability: 'durable' as const, harness: 'claude-code', generation: 1, visibility: 'internal' as const };
    for (let i = 0; i < 3; i++) w.gw.hub.append(session, { ...draft, body: { t: 'native', name: 'system/status' } });
    await wait(400);
    expect(hub.lists()).toHaveLength(n);
    expect((await hub.ask(A, 'sessions.list')).sessions).toEqual([{ id: session, title: 'Trip', state: 'idle', head: log(w, session).at(-1)!.seq }]);
  });

  it('a session created without a title is named after its first message (its first line, at most 40 characters) and keeps that name; one created with a title keeps its own', async () => {
    const { w, hub } = await world();
    const { session } = (await hub.ask(A, 'session.create', {})) as { session: string };
    await until(() => hub.lists().at(-1)?.some((s) => s.id === session));
    expect(hub.lists().at(-1)!.find((s) => s.id === session)).not.toHaveProperty('title');
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: '  Plan a trip to the coast for the whole family next spring\nwith the details' });
    const title = 'Plan a trip to the coast for the whole …';
    await until(() => hub.lists().at(-1)?.find((s) => s.id === session)?.title === title);
    await done(w, session);
    await hub.ask(A, 'session.input', { session, inputId: 'm-2', text: 'something else' });
    await done(w, session, 2);
    expect(((await hub.ask(A, 'sessions.list')).sessions as { id: string; title?: string }[]).find((s) => s.id === session)!.title).toBe(title);

    const titled = await chat(hub);
    await hub.ask(A, 'session.input', { session: titled, inputId: 'm-3', text: 'not the title' });
    await done(w, titled);
    expect(((await hub.ask(A, 'sessions.list')).sessions as { id: string; title?: string }[]).find((s) => s.id === titled)!.title).toBe('Trip');
    // The rule: the first line with text, short; a command names nothing.
    expect(titleFrom('\n\n  hello   there \nmore')).toBe('hello there');
    expect(titleFrom('/help')).toBeUndefined();
    expect(titleFrom('   ')).toBeUndefined();
  });
});
