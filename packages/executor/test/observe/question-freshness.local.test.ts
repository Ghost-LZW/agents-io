import { setImmediate } from 'node:timers/promises';
import type { HarnessEvent } from '@agents-io/protocol';
import { expect, it } from 'vitest';
import { PaneCards } from '../../src/observe/cards.js';
import type { InputPane } from '../../src/observe/pane.js';

const editor = 'Which color?\n› 1. Red\n  2. Other\n\n enter submit   ⌃] skip   ⇧→ main prompt';

it.each(['gone', 'missing', 'changed', 'reply', 'live'])('rechecks the question after delayed ownership verification (%s)', async state => {
  const question = { id: 'q', title: 'Which color?', options: ['Red'], fp: 'fp', requestId: 'r', done: false };
  const queue = new Map([[question.id, question]]);
  const events: HarnessEvent[] = [];
  const calls: string[] = [];
  let screen: string | undefined = editor;
  let release!: () => void;
  const ownership = new Promise<void>(resolve => { release = resolve; });
  const pane: InputPane = {
    where: () => 'terminal', status: async () => undefined,
    read: async () => { calls.push('read'); return screen; },
    holds: async () => { calls.push('holds'); await ownership; return true; },
    enter: async () => false, key: async () => false, paste: async () => false,
  };
  const cards = new PaneCards({
    kind: 'codex', pane: () => pane, key: () => {}, base: () => 'm:test', turn: () => 'turn',
    questions: () => queue, requestTurn: () => 'turn', canReoffer: () => true,
    drainQuestions: () => { calls.push('drain'); if (state === 'reply') question.done = true; },
    emit: batch => events.push(...batch), pace: { readEveryMs: 0, stableMs: 0 },
  });
  await cards.poll(true);
  await setImmediate();
  expect(calls).toEqual(['read']);
  calls.length = 0;

  cards.reofferQuestions(new Map([['r', 'turn']]));
  await cards.poll(true);
  expect(calls).toEqual(['read', 'holds']);
  if (state === 'gone') screen = '• Working (2s • esc to interrupt)\n› Ask Codex to do anything';
  if (state === 'missing') screen = undefined;
  if (state === 'changed') screen = '? 1 question · 1s\n⇧← to answer';
  release();
  await setImmediate();

  expect(calls).toEqual(['read', 'holds', 'read', 'drain']);
  expect(events).toMatchObject(state === 'live'
    ? [{ confirmOnly: true, turnId: 'turn', body: { t: 'request.opened', requestId: 'r' } }]
    : []);
  expect(question.done).toBe(state === 'reply');
});
