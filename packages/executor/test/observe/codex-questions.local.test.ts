import { describe, expect, it } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import type { HarnessEvent } from '@agents-io/protocol';
import { PaneCards } from '../../src/observe/cards.js';
import { CodexTranscriptParser } from '../../src/observe/parse-codex.js';
import type { InputPane } from '../../src/observe/pane.js';

function fixture() {
  const parser = new CodexTranscriptParser({ fileKey: 'fixture1' });
  const events: HarnessEvent[] = [];
  const keys: string[] = [];
  const questions = [{ title: '选择哪一类？', options: ['Local', 'Remote'] }, { title: 'What name?', options: null }];
  const line = (payload: unknown) => events.push(...parser.line({ type: 'event_msg', payload }));
  line({ type: 'task_started', turn_id: 't1' });
  parser.line({ type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'call_q', arguments: JSON.stringify({ questions }) } });
  line({ type: 'item_completed', item: { type: 'AgentMessage', id: 'call_q', delivery: 'async', questions } });
  const screens = ['• Queued follow-up inputs\n  ? 2 questions · 15s\n    ⇧← to answer\n\n› Ask a follow-up question'];
  const pane: InputPane = {
    where: () => 'terminal', holds: async () => true, status: async () => undefined,
    read: async () => screens[0], enter: async () => false,
    key: async key => { keys.push(key); screens.shift(); return true; },
    paste: async text => { keys.push(text); screens.shift(); return true; },
  };
  const cards = new PaneCards({ kind: 'codex', pane: () => pane, base: () => 'm:test', key: () => {},
    emit: batch => events.push(...batch), turn: () => parser.turnId, questions: () => parser.asyncQueue,
    pace: { readEveryMs: 0, keySettleMs: 0, stableMs: 0 },
  });
  const reply = (index: number, answer: string) => line({ type: 'user_message', message: `<send_user_message_question_reply>\n${JSON.stringify([{
    answer, question: questions[index]!.title, questionItemId: JSON.stringify(['request_user_input_async', 'call_q', index]),
  }])}\n</send_user_message_question_reply>` });
  return { cards, screens, keys, events, reply, line };
}

describe('Codex 0.177 queued questions', () => {
  it.each([true, false])('verifies the blocking request_user_input draft before submit (options: %s)', async withOptions => {
    const { cards, screens, keys, events } = fixture();
    const header = '  Question 1/1 (1 unanswered)\n  Which color?\n\n';
    const options = '  › 1. Red                warm\n    2. Blue               calm\n    3. None of the above  Optionally, add details in notes (tab)\n\n';
    const footer = 'enter to submit answer | esc to interrupt';
    screens[0] = header + (withOptions ? options + '  tab to add notes | ' : '  › Type your answer (optional)\n\n  ') + footer;
    await cards.poll(true);
    await setImmediate();
    await cards.poll(true);
    const request = events.map(event => event.body).find(body => body.t === 'request.opened')!;
    expect(request.allowedDecisions).toContain('answer');
    if (withOptions) for (const index of [2, 3]) screens.push(screens[0].replace('› 1.', '  1.').replace(`  ${index}.`, `› ${index}.`));
    const picked = withOptions ? options.replace('› 1.', '  1.').replace('  3.', '› 3.') : '';
    screens.push(header + picked + '  › Green\n\n  ' + (withOptions ? 'tab or esc to clear notes | enter to submit answer' : footer));
    await cards.respond(request.requestId, { kind: 'answer', answers: { menu: 'Green' } });
    expect(keys).toEqual(withOptions ? ['down', 'down', 'Green', 'enter'] : ['Green', 'enter']);
  });

  const first = '  1 of 2\n  选择哪一类？\n\n  › 1. Local\n    2. Remote\n    3. Other\n\n  enter submit   ⌃] skip   ⇧→ main prompt\n  ⇧← next question';
  const second = '  What name?\n\n  Type your answer\n\n  enter submit   ⌃] skip   ⇧→ main prompt';

  it('retires dismissed questions and never re-opens a delayed terminal echo', async () => {
    const { cards, screens, events, reply, line } = fixture();
    await cards.poll(true);
    await setImmediate();
    reply(1, 'Example');
    screens[0] = '• Working (2s • esc to interrupt)\n› Ask Codex to do anything';
    await cards.poll(true);
    line({ type: 'task_complete', turn_id: 't1' });
    reply(1, 'Example');
    expect(events.filter(event => event.body.t === 'request.opened')).toHaveLength(2);
    expect(events.filter(event => event.body.t === 'request.resolved')).toMatchObject([
      { body: { decision: { answers: { answer: 'Example' } } } }, { body: { decision: null } },
    ]);
    expect(events.at(-1)?.body.t).toBe('turn.completed');
  });

  it('opens in order once, expands, selects and writes, suppressing both terminal echoes', async () => {
    const { cards, screens, keys, events, reply } = fixture();
    await cards.poll(true);
    await setImmediate();
    await cards.poll(true);
    const opened = events.map(event => event.body).filter(body => body.t === 'request.opened');
    expect(opened.map(body => body.title)).toEqual(['选择哪一类？', 'What name?']);
    expect(opened[0]!.questions?.[0]?.options).toEqual([{ label: 'Local' }, { label: 'Remote' }]);
    screens.push(first, first.replace('› 1.', '  1.').replace('  2.', '› 2.'), second, second.replace('Type your answer', 'Demo'));
    await cards.respond(opened[0]!.requestId, { kind: 'answer', answers: { answer: 'Remote' } });
    reply(0, 'Remote');
    await cards.respond(opened[1]!.requestId, { kind: 'answer', answers: { answer: 'Demo' } });
    reply(1, 'Demo');
    expect(keys).toEqual(['shift-left', 'down', 'enter', 'Demo', 'enter']);
    expect(events.filter(event => event.body.t.startsWith('request.'))).toHaveLength(2);
  });

  it('resolves a terminal reply once and rejects a changed editor before pressing Enter', async () => {
    const { cards, screens, keys, events, reply } = fixture();
    screens[0] = first;
    await cards.poll(true);
    const opened = events.map(event => event.body).filter(body => body.t === 'request.opened');
    reply(0, 'Local');
    reply(0, 'Local');
    expect(events.filter(event => event.body.t === 'request.resolved')).toMatchObject([{ body: { requestId: opened[0]!.requestId, decision: { answers: { answer: 'Local' } } } }]);
    screens[0] = second.replace('Type your answer', 'a local draft');
    for (const request of opened) await expect(cards.respond(request.requestId, { kind: 'answer', answers: { answer: 'Demo' } })).rejects.toMatchObject({ code: 'stale_request' });
    expect(keys).toEqual([]);
  });
});
