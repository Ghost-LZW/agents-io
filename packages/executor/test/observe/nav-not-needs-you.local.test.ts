import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import { PaneCards } from '../../src/observe/cards.js';
import type { InputPane } from '../../src/observe/pane.js';
import { readCodexScreen, typeableBox } from '../../src/observe/screen.js';
import { ScreenWatch } from '../../src/observe/watch.js';

/*
 * What needs the person is a question, not the harness's own navigation: a side pane, a picker or an
 * overlay the person opened, with the harness idle, opens no "waiting for an answer" request (and one
 * open is resolved); and a status read before a turn ended opens none either.
 */

const WIDTH = 72;
/** Terminal cells of a plain line (CJK wide, the rest narrow): the test pads the main column by them. */
const cellsOf = (s: string) => [...s].reduce((n, ch) => n + (/[　-鿿＀-｠]/.test(ch) ? 2 : 1), 0);
const pad = (s: string) => {
  if (cellsOf(s) > WIDTH) throw new Error(`wider than the main column: ${s}`);
  return s + ' '.repeat(WIDTH - cellsOf(s));
};
/** Codex with its agents pane open right of the main column (the separator drawn dim, as Codex does). */
const withSide = (main: string[], side: string[]) => main.map((l, i) => `${pad(l)}\x1b[2m│\x1b[0m${side[i] ? ` ${side[i]}` : ''}`).join('\n');

const idleMain = [
  '• Done: 风扇已降到 40%，日志已写好。',
  '',
  '  Worked for 1m 19s • 15:39',
  '',
  '› Ask Codex to do anything',
  '',
  '  sample-model high · ~/work/sample-app · 排查风扇',
  '  ← for agents · ? for shortcuts    Goal stalled (/goal)',
];
const agentsSide = ['· explorer', '  ~/work/sample-app', '· reviewer', '', '', '', '', 'enter open · esc back · ↑/↓ move · ⌃x - hide pane'];
const agentsPane = withSide(idleMain, agentsSide);

describe('the harness\'s own navigation is not a question', () => {
  it('reads Codex with its agents pane open as navigation: not typed into, asking nothing', () => {
    expect(readCodexScreen(agentsPane)).toEqual({ kind: 'dialog', nav: true });
    // Pickers and the transcript overlay the person opened: navigation too.
    expect(readCodexScreen(['  Select Model and Effort', '› 1. model-alpha (current)', '  2. model-beta', '  enter select · esc back'].join('\n'))).toEqual({ kind: 'dialog', nav: true });
    expect(readCodexScreen(['  T R A N S C R I P T', '  Turn 1 output...', '', '  ↑/↓ to scroll · esc to close'].join('\n'))).toEqual({ kind: 'dialog', nav: true });
    // A pointer at a question waiting elsewhere stays a question.
    expect(readCodexScreen(['› Ask Codex to do anything', '  sample-model medium · ~/work/sample-app · ⇧← pending question'].join('\n'))).toEqual({ kind: 'dialog' });
    // Beside the pane, the main column is read for itself: working stays working, a question stays a question.
    const workingMain = ['• Working (3s • esc to interrupt)', '', '› Ask Codex to do anything', '', '  sample-model high · ~/work/sample-app', '  ← for agents · ? for shortcuts'];
    expect(readCodexScreen(withSide(workingMain, agentsSide.slice(-6)))).toEqual({ kind: 'working' });
    const askingMain = ['  Question 1/1 (1 unanswered)', '  Which color?', '  › 1. Red', '    2. Blue', '  tab to add notes | enter to submit answer | esc to interrupt'];
    const asking = readCodexScreen(withSide(askingMain, ['', '', '', '', 'enter open · esc back']));
    expect(asking.kind).toBe('dialog');
    expect(asking).not.toHaveProperty('nav');
  });

  it('reads only the main composer when the footer offers to focus the sidebar', () => {
    const focusSide = '⌃x s focus sidebar';
    const passive = ['', '', '', '', '› Another draft', '', '  model · ~/other', focusSide];
    const placeholder = '\x1b[2mAsk Codex to do anything\x1b[0m';
    const idle = withSide(idleMain, passive).replace('Ask Codex to do anything', placeholder);
    expect(readCodexScreen(idle)).toMatchObject({ kind: 'idle', box: '' });
    expect(typeableBox('codex', idle)?.box).toBe('');
    const draft = idle.replace(placeholder, 'draft in main'.padEnd(24));
    expect(typeableBox('codex', draft)?.box).toBe('draft in main');
    const active = withSide(['• Working (3s • esc to interrupt)', ...idleMain.slice(1, -1), '  tab to queue message'], passive).replace('Ask Codex to do anything', placeholder);
    expect(typeableBox('codex', active)?.box).toBe('');
    for (const hint of ['enter open · esc back · ↑/↓ move', '⌃x s focus sidebar · esc back', 'focus sidebar', '⌃/ to switch · ⌃c to archive', '']) {
      expect(typeableBox('codex', active.replace(focusSide, hint)), hint).toBeUndefined();
      expect(typeableBox('codex', idle.replace(focusSide, hint)), hint).toBeUndefined();
    }
  });

  it('distinguishes the active side chat from the main composer before and after a paste', () => {
    const left = ['• Working (3s • esc to interrupt)', '', '› hi', '', '  model · ~/main', '  tab to queue message · ⌃/ for side'];
    const right = ['', '', '› side', '', 'model · ~/other', ''];
    expect(typeableBox('codex', withSide(left, right))?.box).toBe('hi');
    const focused = withSide(['', '', '›', '', '  model · ~/main', ''], [...right.slice(0, -1), '← for agents · Side from main thread · ⌃/ to switch']);
    expect(typeableBox('codex', focused)).toBeUndefined();
    expect(readCodexScreen(focused)).toMatchObject({ kind: 'dialog', nav: true });
    expect(typeableBox('codex', withSide(left, [...right.slice(0, -1), 'esc back']))).toBeUndefined();
  });

  it('opens no needs-you request for the agents pane, and resolves one left open from before #OV-5', async () => {
    const emitted: HarnessEvent[] = [];
    const pane: InputPane = {
      where: () => 'herdr w1:p1',
      read: async () => agentsPane,
      status: async () => 'idle',
      holds: async () => true,
      paste: async () => true,
      enter: async () => true,
      key: async () => true,
    };
    const cards = new PaneCards({ kind: 'codex', pane: () => pane, key: () => undefined, emit: (e) => emitted.push(...e), base: () => 'm:c', turn: () => undefined, pace: { readEveryMs: 1, stableMs: 1, quietMs: 1 } });
    const watch = new ScreenWatch({
      kind: 'codex',
      cards,
      takesCards: () => true,
      hasPane: () => true,
      turnId: () => undefined,
      where: () => 'herdr w1:p1',
      mintBase: () => 'b:c:idle:1',
      emit: (e) => emitted.push(...e),
      idleWatchMs: 1,
    });
    // The request an earlier executor opened for this screen (the cursor carries it).
    watch.restore({ requestId: 'b:c:idle:7:1' });
    for (let i = 0; i < 5; i += 1) {
      await watch.poll(false, false);
      await new Promise((r) => setTimeout(r, 5));
    }
    watch.sync(false, { immediate: true });
    expect(cards.hasUnrecognizedDialog).toBe(false);
    expect(emitted.filter((e) => e.body.t === 'request.opened')).toEqual([]);
    expect(emitted.filter((e) => e.body.t === 'request.resolved').map((e) => (e.body as { requestId: string }).requestId)).toEqual(['b:c:idle:7:1']);
    expect(watch.blocked).toBeUndefined();
    cards.close();
  });

  it('opens nothing at a turn\'s end from a status read before it ended #OV-5', () => {
    const emitted: HarnessEvent[] = [];
    let turn: string | undefined = 't-1';
    let statusAt = Date.now() - 1000;
    const watch = new ScreenWatch({
      kind: 'codex',
      takesCards: () => false,
      hasPane: () => true,
      turnId: () => turn,
      where: () => 'herdr w1:p1',
      mintBase: (t) => `b:c:${t ?? 'idle'}`,
      emit: (e) => emitted.push(...e),
      statusAt: () => statusAt,
    });
    const opened = () => emitted.filter((e) => e.body.t === 'request.opened').map((e) => (e.body as { requestId: string }).requestId);
    // Blocked during the turn: the request opens.
    watch.sync(true);
    expect(opened()).toEqual(['b:c:t-1']);
    // The turn ends; herdr's last word, read before the end, still says blocked.
    turn = undefined;
    watch.unblockIfTurnEnded(turn);
    watch.sync(true);
    watch.sync(true);
    expect(opened()).toEqual(['b:c:t-1']);
    expect(watch.blocked).toBeUndefined();
    // A status read after the end that still says blocked: that is a question now.
    statusAt = Date.now() + 1;
    watch.sync(true);
    expect(opened()).toEqual(['b:c:t-1', 'b:c:idle']);
  });
});
