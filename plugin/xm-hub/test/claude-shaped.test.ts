import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '@agents-io/protocol';
import { toXmEvent } from '../src/projection.js';
import { until } from './helpers.js';
import { A, B, ccWorld, chat, log, passing, settle, types, type XmEvent } from './xm-hub-helpers.js';

/*
 * The xm hub provider against a harness shaped like Claude Code's adapter (`cc-harness.ts`: the
 * events, envelopes and order real turns of the CLI give, written by hand), where the FakeHarness's
 * simpler stream would hide what a client is really sent.
 */

const deltas = (es: XmEvent[], stream: string) => es.filter((e) => e.body.t === 'text.delta' && e.body.stream === stream).map((e) => String(e.body.delta)).join('');
const durable = (es: XmEvent[]) => es.filter((e) => !passing(e));

describe('xm hub provider: what a Claude Code turn sends a hub client', () => {
  it('an approval as the CLI asks it (the step first, then the request with the same tool use and what it approves as written, the CLI\'s "always" offered), denied with a message: the message is in no frame, neither request.resolved nor the declined step\'s result; the CLI\'s suggestions, blocked path, raw input and its own events never leave; a write answered "always" reaches the CLI as allow once; the turn\'s files (diff.updated) are not sent #PR-4', async () => {
    const { w, hub, harness } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'run rm -rf build' });
    const opened = await hub.got(A, 'request.opened');
    const requestId = opened.body.requestId as string;
    const before = types(hub.session(A));
    expect(before.indexOf('item.started')).toBeLessThan(before.indexOf('request.opened'));
    expect(opened.body).toEqual({
      t: 'request.opened',
      requestId,
      kind: 'tool_approval',
      title: 'Bash: rm -rf build',
      risk: { writes: true, elevated: true },
      // What is approved, as the adapter writes it for a person: the command whole and what it says it does.
      inputPreview: expect.stringMatching(/^rm -rf build\n# Run what was asked \(/),
      allowedDecisions: ['allow_once', 'allow_session', 'deny'],
      allowAlways: true,
      defaultDeny: false,
      // What "always" means here: the plugin keeps it, nothing is written to the agent's settings.
      resolver: { note: expect.stringContaining('this same Bash call') },
    });
    await hub.ask(A, 'session.resolve', { session, requestId, decision: { kind: 'deny', message: 'ask the owner first' } });
    await hub.got(A, 'turn.completed');
    await until(() => hub.session(A).at(-1)?.body.state === 'idle');

    const events = hub.session(A);
    expect(events.find((e) => e.body.t === 'request.resolved')!.body).toEqual({ t: 'request.resolved', requestId, decision: { kind: 'deny' }, by: { kind: 'human' } });
    // Declined: the status says it; the result (the denial as the CLI hands it to the model) is not carried.
    expect(events.find((e) => e.body.t === 'item.completed')!.body).toEqual({ t: 'item.completed', item: { itemId: expect.any(String), type: 'command', title: 'Bash: rm -rf build', status: 'declined', inputSummary: 'rm -rf build' } });
    const sent = JSON.stringify(hub.events);
    const nativeId = harness.sessions[0]!.nativeId();
    for (const never of ['ask the owner', 'localSettings', 'addRules', 'blockedPath', 'decisionReason', 'toolName', 'allowSessionAs', 'system/init', 'command_lifecycle', 'assistant/thinking', 'rate_limit_event', 'output_tokens', nativeId]) expect(sent).not.toContain(never);
    // The harness got the message (the model reads it), and the log keeps it.
    expect(harness.decisions.get(requestId)).toEqual({ kind: 'deny', message: 'ask the owner first' });
    expect(JSON.stringify(log(w, session))).toContain('ask the owner first');

    // A file write, answered "always": a file_change request; the CLI's offer (a mode that stops asking about edits) is
    // neither sent nor applied, the CLI is told allow once.
    await hub.ask(A, 'session.input', { session, inputId: 'm-2', text: 'write notes/poem.txt' });
    const write = await hub.got(A, 'request.opened', 2);
    expect(write.body).toMatchObject({ kind: 'file_change', title: 'Write: /work/notes/poem.txt', risk: { writes: true }, inputPreview: 'notes/poem.txt\n+Rivers run.', allowedDecisions: ['allow_once', 'allow_session', 'deny'] });
    await hub.ask(A, 'session.resolve', { session, requestId: write.body.requestId, decision: { kind: 'allow_session' } });
    await hub.got(A, 'turn.completed', 2);
    expect(harness.decisions.get(write.body.requestId as string)).toEqual({ kind: 'allow_once' });
    expect(hub.session(A).findLast((e) => e.body.t === 'item.completed')!.body.item).toMatchObject({ type: 'file_change', status: 'completed', result: { preview: 'created notes/poem.txt (+1)' } });
    for (const never of ['acceptEdits', 'setMode']) expect(JSON.stringify(hub.events)).not.toContain(never);
    // The turn's files and their counts are logged, and no body a client is sent (not in the projection's list).
    expect(log(w, session).some((e) => e.body.t === 'diff.updated')).toBe(true);
    expect(types(hub.session(A))).not.toContain('diff.updated');
  });

  it('text as the CLI writes it: reasoning and answer streamed, a non-final snapshot per message, a final one with the last message; the seq jumps over the CLI\'s own events; a replay draws the same chat; the head a subscription answers is the last event sent, not the CLI\'s bookkeeping logged after the turn #PR-4', async () => {
    const { w, hub } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'run ls -la' });
    const opened = await hub.got(A, 'request.opened');
    await hub.ask(A, 'session.resolve', { session, requestId: opened.body.requestId, decision: { kind: 'allow_once' } });
    const completed = await hub.got(A, 'turn.completed');
    // The CLI's own event after the turn: logged after everything a client is sent, never sent.
    await until(() => log(w, session).some((e) => e.body.t === 'native' && e.seq > completed.seq));
    await settle();
    const live = hub.session(A);
    expect(deltas(live, 'reasoning')).toBe('Let me look at this.');
    expect(deltas(live, 'answer')).toBe('I will run it.The folder has README.md and src.');
    expect(live.filter((e) => e.body.t === 'text.snapshot').map((e) => e.body)).toEqual([
      { t: 'text.snapshot', text: 'I will run it.', final: false },
      { t: 'text.snapshot', text: 'The folder has README.md and src.', final: false },
      { t: 'text.snapshot', text: 'The folder has README.md and src.', final: true },
    ]);
    expect(live.find((e) => e.body.t === 'item.completed')!.body.item).toEqual({ itemId: expect.any(String), type: 'command', title: 'Bash: ls -la', status: 'completed', inputSummary: 'ls -la', result: { preview: 'README.md\nsrc', truncated: false, isError: false } });
    const seqs = durable(live).map((e) => e.seq);
    expect(seqs).toEqual([...new Set(seqs)].sort((x, y) => x - y));
    expect(seqs.some((s, i) => i > 0 && s - seqs[i - 1]! > 1)).toBe(true);
    const last = seqs.at(-1)!;
    expect(log(w, session).at(-1)!.seq).toBeGreaterThan(last);

    expect(await hub.ask(B, 'session.subscribe', { session, fromSeq: 0 })).toEqual({ head: last });
    await until(() => hub.session(B).length === durable(live).length);
    expect(hub.session(B)).toEqual(durable(live));
    // From that head nothing comes again, and nothing is waited for.
    const C = 'c3';
    expect(await hub.ask(C, 'session.subscribe', { session, fromSeq: last })).toEqual({ head: last });
    await settle();
    expect(hub.session(C)).toEqual([]);
  });

  it('a subagent\'s own text and a command\'s output never stream into the answer: text deltas are the main answer\'s and its reasoning\'s only; a declined step carries no result; plan.updated is carried as steps #PR-4', async () => {
    const { hub } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'use a subagent' });
    await hub.got(A, 'turn.completed');
    const events = hub.session(A);
    expect(JSON.stringify(events)).not.toContain('subagent musing');
    expect(new Set(events.filter((e) => e.body.t === 'text.delta').map((e) => e.body.stream))).toEqual(new Set(['reasoning', 'answer']));
    expect(deltas(events, 'answer')).toBe('The folder has a README.');
    expect(events.filter((e) => e.body.t === 'plan.updated').map((e) => e.body)).toEqual([
      { t: 'plan.updated', steps: [{ text: 'Look around', status: 'in_progress' }, { text: 'Report', status: 'pending' }] },
      { t: 'plan.updated', steps: [{ text: 'Look around', status: 'completed' }, { text: 'Report', status: 'in_progress' }] },
    ]);

    // The mapping itself, event by event.
    const base = { v: 1 as const, sessionKey: 'S', seq: 7, harness: 'claude-code', generation: 1, visibility: 'participants' as const, ts: 5, level: 'primary' as const, audience: 'answer' as const, durability: 'ephemeral' as const };
    const ev = (body: SessionEvent['body'], extra: Partial<SessionEvent> = {}) => ({ ...base, body, ...extra }) as SessionEvent;
    const opts = { mayResolve: () => true };
    expect(toXmEvent(ev({ t: 'text.delta', stream: 'answer', delta: 'mine' }), opts)!.body).toEqual({ t: 'text.delta', stream: 'answer', delta: 'mine' });
    expect(toXmEvent(ev({ t: 'text.delta', stream: 'answer', delta: 'the subagent\'s' }, { parentItemId: 'toolu_agent', level: 'detail' }), opts)).toBeUndefined();
    expect(toXmEvent(ev({ t: 'text.delta', stream: 'command_output', delta: 'total 0' }, { itemId: 'toolu_1', level: 'detail', audience: 'commentary' }), opts)).toBeUndefined();
    const declined = { itemId: 'toolu_1', type: 'command' as const, title: 'Bash: x', status: 'declined' as const, result: { preview: 'ask the owner first', truncated: false, isError: true } };
    expect(toXmEvent(ev({ t: 'item.completed', item: declined }, { durability: 'durable', level: 'detail', audience: 'commentary' }), opts)!.body).toEqual({ t: 'item.completed', item: { itemId: 'toolu_1', type: 'command', title: 'Bash: x', status: 'declined' } });
  });

  it('a question as the CLI asks it (AskUserQuestion inside a step of its own, ids "0", "1"…, none secret): answered by id, the answer shown back, the step completes with it #RQ-1', async () => {
    const { hub, harness } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'ask me a question' });
    const opened = await hub.got(A, 'request.opened');
    const requestId = opened.body.requestId as string;
    expect(types(hub.session(A)).indexOf('item.started')).toBeLessThan(types(hub.session(A)).indexOf('request.opened'));
    expect(opened.body).toEqual({
      t: 'request.opened',
      requestId,
      kind: 'question',
      title: 'Question: Which color?',
      risk: {},
      questions: [{ id: '0', text: 'Which color?', header: 'Color', options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }] }],
      allowedDecisions: ['answer', 'deny'],
      allowAlways: false,
      defaultDeny: false,
    });
    await hub.ask(A, 'session.resolve', { session, requestId, decision: { kind: 'answer', answers: { '0': 'Red' } } });
    await hub.got(A, 'turn.completed');
    const events = hub.session(A);
    expect(events.find((e) => e.body.t === 'request.resolved')!.body).toEqual({ t: 'request.resolved', requestId, decision: { kind: 'answer', answers: { '0': 'Red' } }, by: { kind: 'human' } });
    expect(String((events.find((e) => e.body.t === 'item.completed')!.body.item as { result: { preview: string } }).result.preview)).toContain('"Which color?"="Red"');
    expect(events.findLast((e) => e.body.t === 'text.snapshot')!.body).toEqual({ t: 'text.snapshot', text: 'You picked Red.', final: true });
    expect(harness.decisions.get(requestId)).toEqual({ kind: 'answer', answers: { '0': 'Red' } });
  });

  it('a turn the CLI fails (its words as the text so far, the error on turn.completed, no notice) and one interrupted (what was written stays, durable): the client reads both live and in a replay alike #PR-4', async () => {
    const { hub } = await ccWorld();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'fail now' });
    const failed = await hub.got(A, 'turn.completed');
    expect(failed.body).toEqual({ t: 'turn.completed', turnId: failed.turnId, status: 'failed', error: { code: 'api_error', retryable: false, message: 'API Error: the model was not found' } });
    const events = hub.session(A);
    expect(events.filter((e) => e.body.t === 'notice')).toEqual([]);
    expect(events.findLast((e) => e.body.t === 'text.snapshot')!.body).toEqual({ t: 'text.snapshot', text: 'API Error: the model was not found', final: false });

    await until(() => hub.session(A).at(-1)?.body.state === 'idle');
    await hub.ask(A, 'session.input', { session, inputId: 'm-2', text: 'slow count' });
    await until(() => deltas(hub.session(A), 'answer') === 'counting 1 2 3');
    await hub.ask(A, 'session.interrupt', { session });
    expect((await hub.got(A, 'turn.completed', 2)).body).toMatchObject({ status: 'interrupted' });
    const partial = hub.session(A).findLast((e) => e.body.t === 'text.snapshot')!;
    expect(partial.body).toEqual({ t: 'text.snapshot', text: 'counting 1 2 3', final: false });
    await until(() => hub.session(A).at(-1)?.body.state === 'idle');
    await settle();

    await hub.ask(B, 'session.subscribe', { session, fromSeq: 0 });
    await until(() => hub.session(B).length === durable(hub.session(A)).length);
    expect(hub.session(B)).toEqual(durable(hub.session(A)));
    expect(hub.session(B).some((e) => e.seq === partial.seq && e.body.text === 'counting 1 2 3')).toBe(true);
  });
});
