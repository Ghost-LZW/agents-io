import { describe, expect, it } from 'vitest';
import { classifyRequestRisk, type HarnessEvent } from '@agents-io/protocol';
import { answerLaunchPrompt, PaneCards, type PaneCardsOptions } from '../../src/observe/cards.js';
import type { InputPane, PaneKey } from '../../src/observe/pane.js';
import { readMenu } from '../../src/observe/screen.js';
import { MENU_OPTIONS, idleScreen, menuScreen, workingScreen, type MenuName } from './menus.js';

/*
 * Menus as cards and stop, on a fake pane (docs/design/observe-only §6, §5.7, increment 5; INVARIANTS
 * OV-5, PL-9): a card opens once a menu reads the same twice; its answer is the menu's own keys, one
 * at a time, each journaled before it is pressed and each after a fresh read that matches the card;
 * a menu that changed is never pressed (the card is replaced); Escape stops a working turn.
 */

interface Screen {
  menu?: MenuName;
  cursor: number;
  working: boolean;
  holds: boolean;
  log: string[];
  /** What a confirming key did (the menu goes away). */
  chosen: Array<number | 'escape'>;
  /** Called after each key (a test changes the screen there). */
  afterKey?: (k: PaneKey) => void;
}

const pace = { readEveryMs: 5, stableMs: 10, quietMs: 50 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fake(over: Partial<Screen> = {}, extra: Partial<PaneCardsOptions> = {}) {
  const s: Screen = { cursor: 1, working: false, holds: true, log: [], chosen: [], ...over };
  const pane: InputPane = {
    where: () => 'herdr w1:p2',
    read: async () => {
      s.log.push('read');
      return s.menu ? menuScreen(s.menu, s.cursor) : s.working ? workingScreen() : idleScreen();
    },
    status: async () => (s.menu ? 'blocked' : 'idle'),
    paste: async () => false,
    enter: async () => false,
    key: async (k) => {
      s.log.push(`key ${k}`);
      if (s.menu && k === 'down') s.cursor = Math.min(MENU_OPTIONS[s.menu].length, s.cursor + 1);
      else if (s.menu && k === 'up') s.cursor = Math.max(1, s.cursor - 1);
      else if (s.menu && k === 'enter') (s.chosen.push(s.cursor), (s.menu = undefined), (s.cursor = 1));
      else if (k === 'escape') (s.chosen.push('escape'), (s.menu = undefined), (s.working = false));
      s.afterKey?.(k);
      return true;
    },
    holds: async () => s.holds,
  };
  const emitted: HarnessEvent[] = [];
  let choiceless = 0;
  const cards = new PaneCards({
    pane: () => pane,
    key: (cid, k) => s.log.push(`journal ${cid} ${k}`),
    emit: (evs) => emitted.push(...evs),
    base: () => 'm:fk',
    turn: () => 'o:t1',
    beforeOpen: () => (choiceless += 1),
    pace,
    ...extra,
  });
  /** Poll until `pred` (the session's loop, with herdr saying `blocked` while a menu shows). */
  const until = async <T>(pred: () => T | undefined | false, ms = 2000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = pred();
      if (v) return v;
      if (Date.now() > end) throw new Error('timed out');
      await cards.poll(s.menu !== undefined);
      await sleep(3);
    }
  };
  const opened = () => emitted.filter((e) => e.body.t === 'request.opened').map((e) => e.body as Extract<HarnessEvent['body'], { t: 'request.opened' }>);
  const resolved = () => emitted.filter((e) => e.body.t === 'request.resolved').map((e) => (e.body as { requestId: string }).requestId);
  return { s, pane, cards, emitted, opened, resolved, until, choiceless: () => choiceless };
}

describe('menus as cards and stop in a pane (observe-only increment 5) #OV-5', () => {
  it('a Bash menu read the same twice opens one card (the choiceless request resolved first); allow_once is a journaled Enter after a matching read', async () => {
    const f = fake({ menu: 'bash' });
    const card = await f.until(() => f.opened()[0]);
    expect(card).toMatchObject({ kind: 'tool_approval', allowedDecisions: ['allow_once', 'deny'], allowAlways: false });
    expect(card.requestId).toMatch(/^m:fk:[0-9a-f]{8}:[0-9a-f]{6}$/);
    expect(f.choiceless()).toBe(1);
    expect(f.emitted[0]!.turnId).toBe('o:t1');
    // Polled on: still one card.
    for (let i = 0; i < 5; i += 1) (await f.cards.poll(true), await sleep(6));
    expect(f.opened()).toHaveLength(1);
    f.s.log.length = 0;
    await f.cards.respond(card.requestId, { kind: 'allow_once' });
    expect(f.s.log).toEqual(['read', `journal r:${card.requestId} enter`, 'key enter']);
    expect(f.s.chosen).toEqual([1]);
    // Answered: no request.resolved from here (the host resolved it), and no second card for it.
    for (let i = 0; i < 5; i += 1) (await f.cards.poll(false), await sleep(6));
    expect(f.opened()).toHaveLength(1);
    expect(f.resolved()).toEqual([]);
  });

  it('allow_session on an edit menu: an arrow, a read that finds the cursor moved, then Enter, each key journaled first; a question answered by label; deny is Escape', async () => {
    const f = fake({ menu: 'edit' });
    const edit = await f.until(() => f.opened()[0]);
    expect(edit).toMatchObject({ kind: 'file_change', risk: { writes: true } });
    f.s.log.length = 0;
    await f.cards.respond(edit.requestId, { kind: 'allow_session' });
    expect(f.s.log).toEqual(['read', `journal r:${edit.requestId} down`, 'key down', 'read', `journal r:${edit.requestId} enter`, 'key enter']);
    expect(f.s.chosen).toEqual([2]);

    await sleep(60);
    f.s.menu = 'question';
    const q = await f.until(() => f.opened()[1]);
    expect(q).toMatchObject({ kind: 'question', allowedDecisions: ['answer', 'deny'] });
    // Its free-text choice is left to the terminal: refused, nothing pressed, the card replaced (never left open).
    f.s.log.length = 0;
    await expect(f.cards.respond(q.requestId, { kind: 'answer', answers: { menu: 'Type something.' } })).rejects.toMatchObject({ code: 'decision_unavailable' });
    expect(f.s.log).toEqual(['read']);
    expect(f.resolved()).toContain(q.requestId);
    const q2 = await f.until(() => f.opened()[2]);
    await f.cards.respond(q2.requestId, { kind: 'answer', answers: { menu: 'Blue' } });
    expect(f.s.chosen).toEqual([2, 2]);
    expect(f.s.log.filter((l) => l.startsWith('key')).slice(-2)).toEqual(['key down', 'key enter']);

    await sleep(60);
    f.s.menu = 'bash';
    const b = await f.until(() => f.opened()[3]);
    f.s.log.length = 0;
    await f.cards.respond(b.requestId, { kind: 'deny' });
    expect(f.s.log).toEqual(['read', `journal r:${b.requestId} escape`, 'key escape']);
    expect(f.s.chosen.at(-1)).toBe('escape');
  });

  it('a custom value cannot drive an approval even if it names an option', async () => {
    const f = fake({ menu: 'bash' });
    const q = await f.until(() => f.opened()[0]);
    f.s.log.length = 0;
    await expect(f.cards.respond(q.requestId, { kind: 'answer', answers: { claudeSingleSelect: ['Yes'] } }))
      .rejects.toMatchObject({ code: 'decision_unavailable' });
    expect(f.s.log).toEqual(['read']);
  });

  function writable() {
    const f = fake({ menu: 'question' }, { pace: { ...pace, keySettleMs: 25, keyPollMs: 2 } });
    let draft = '';
    f.pane.read = async () => {
      const screen = menuScreen('question', f.s.cursor).replace('Type something.', draft || '\x1b[7mT\x1b[0;2mype something.\x1b[0m');
      return f.s.cursor === 3 ? screen.replace('Esc to cancel', 'ctrl+g to edit in Vim · Esc to cancel') : screen;
    };
    f.pane.paste = async text => {
      f.s.log.push('paste ' + text);
      draft += text;
      return true;
    };
    return f;
  }

  it.each(['松石绿 1', '1', 'Blue', 'Chat about this', 'Type something.'])('writes literal %s only in the verified editor', async text => {
    const f = writable();
    const q = await f.until(() => f.opened()[0]);
    const id = q.questions![0]!.id;
    const answer = { kind: 'answer' as const, answers: { [id]: [text] } };
    await f.cards.respond(q.requestId, answer);
    expect(f.s.chosen).toEqual([3]);
    expect(f.s.log.slice(-4)).toEqual([`journal r:${q.requestId} paste`, 'paste ' + text, `journal r:${q.requestId} enter`, 'key enter']);
    await expect(f.cards.respond(q.requestId, answer)).rejects.toThrow();
    expect(f.s.chosen).toEqual([3]);
  });

  it.each(['', ' ', 'x\ny', 'x\ty', 'x\x1by', 'x\x85y'])('refuses invalid or unverifiable %j before navigation', async text => {
    const f = writable();
    const q = await f.until(() => f.opened()[0]);
    await expect(f.cards.respond(q.requestId, { kind: 'answer', answers: { claudeSingleSelect: [text] } })).rejects.toMatchObject({ code: 'decision_unavailable' });
    expect(f.s.log).toEqual([]);
  });

  it.each(['draft', 'missing hint', 'wrong text', 'changed title', 'moved cursor', 'identity'])('stops before Enter on %s', async problem => {
    const f = writable();
    const q = await f.until(() => f.opened()[0]);
    const read = f.pane.read;
    f.pane.read = async n => {
      const screen = (await read(n))!;
      if (problem === 'draft') return screen.replace(/\x1b\[[0-9;]+m/g, '');
      if (problem === 'missing hint') return screen.replace('ctrl+g to edit in Vim · ', '');
      if (problem === 'wrong text') return screen.replace('松石绿', '松石');
      if (problem === 'changed title' && screen.includes('松石绿')) return screen.replace('button', 'wall');
      if (problem === 'moved cursor' && screen.includes('松石绿')) return screen.replace('❯ 3.', '  3.').replace('  2.', '❯ 2.');
      return screen;
    };
    if (problem === 'identity') f.pane.holds = async () => !f.s.log.includes('paste 松石绿');
    await expect(f.cards.respond(q.requestId, { kind: 'answer', answers: { claudeSingleSelect: ['松石绿'] } })).rejects.toMatchObject({ code: 'stale_request' });
    expect(f.s.chosen).toEqual([]);
    expect(f.s.log.includes('paste 松石绿')).toBe(!['draft', 'missing hint'].includes(problem));
  });

  it('Chat about this crosses the held write-in and confirms only the separated action', async () => {
    const f = fake({ menu: 'question' });
    const q = await f.until(() => f.opened()[0]);
    const option = q.questions![0]!.options!.find(o => o.label === 'Chat about this')!;
    f.s.log.length = 0;
    await f.cards.respond(q.requestId, { kind: 'answer', answers: { [q.questions![0]!.id]: option.label } });
    expect(f.s.log).toEqual(['down', 'down', 'down', 'enter'].flatMap(k => ['read', `journal r:${q.requestId} ${k}`, `key ${k}`]));
    expect(f.s.chosen).toEqual([4]);
  });

  it('does not press Enter if the chat action loses its separator at the last read', async () => {
    const f = fake({ menu: 'question' });
    const q = await f.until(() => f.opened()[0]);
    const read = f.pane.read;
    f.pane.read = async lines => (await read(lines))?.replace(/─+\n ❯ 4\./, ' ❯ 4.');
    await expect(f.cards.respond(q.requestId, { kind: 'answer', answers: { menu: 'Chat about this' } })).rejects.toMatchObject({ code: 'stale_request' });
    expect(f.s.log.filter(l => l.startsWith('key'))).toEqual(['key down', 'key down', 'key down']);
    expect(f.s.chosen).toEqual([]);
  });

  it('a stale card: the menu changed before the answer, or after its first arrow: nothing (more) pressed, stale_request, the card closed with a notice and a fresh one opened', async () => {
    const f = fake({ menu: 'bash' });
    const first = await f.until(() => f.opened()[0]);
    f.s.menu = 'bash-rm';
    f.s.log.length = 0;
    await expect(f.cards.respond(first.requestId, { kind: 'allow_once' })).rejects.toMatchObject({ code: 'stale_request', message: expect.stringContaining('the menu changed; nothing was pressed') });
    expect(f.s.log).toEqual(['read']);
    expect(f.resolved()).toEqual([first.requestId]);
    expect(f.emitted.some((e) => e.body.t === 'notice' && /the answer was not pressed/.test((e.body as { message: string }).message))).toBe(true);
    const fresh = await f.until(() => f.opened()[1]);
    expect(fresh.requestId).not.toBe(first.requestId);
    expect(fresh.inputPreview).toContain('rm -rf build');
    // The old card's answer again: nothing pressed.
    await expect(f.cards.respond(first.requestId, { kind: 'allow_once' })).rejects.toMatchObject({ code: 'stale_request' });

    // Changed right after the first arrow: the Enter is never pressed on it.
    f.s.menu = 'edit';
    const ed = await f.until(() => f.opened().find((c) => c.kind === 'file_change'));
    expect(f.resolved()).toContain(fresh.requestId);
    f.s.afterKey = (k) => {
      if (k === 'down') f.s.menu = 'bash';
    };
    f.s.log.length = 0;
    await expect(f.cards.respond(ed.requestId, { kind: 'allow_session' })).rejects.toMatchObject({ code: 'stale_request', message: expect.stringContaining('nothing more was pressed') });
    expect(f.s.log).toEqual(['read', `journal r:${ed.requestId} down`, 'key down', 'read']);
    expect(f.s.chosen).toEqual([]);
  });

  it('nothing is pressed where the pane no longer holds the agent, for a decision the menu does not offer, or without a journal', async () => {
    const f = fake({ menu: 'yes-no' });
    const card = await f.until(() => f.opened()[0]);
    expect(card.allowedDecisions).toEqual(['allow_once', 'deny']);
    // Not offered: refused, and the card replaced (the lane resolved it; a menu still there needs a card).
    await expect(f.cards.respond(card.requestId, { kind: 'allow_session' })).rejects.toMatchObject({ code: 'decision_unavailable' });
    expect(f.resolved()).toEqual([card.requestId]);
    const again = await f.until(() => f.opened()[1]);
    f.s.holds = false;
    f.s.log.length = 0;
    // The pane is asked before the read: the read stays the last look before a key.
    await expect(f.cards.respond(again.requestId, { kind: 'allow_once' })).rejects.toMatchObject({ code: 'stale_request', message: expect.stringContaining('no longer holds the agent') });
    expect(f.s.log).toEqual([]);
    // A choiceless request's decision presses nothing: refused.
    await expect(f.cards.respond('b:fk:o:t1:s3', { kind: 'deny' })).rejects.toMatchObject({ code: 'decision_unavailable' });
    // Without a journal port no card opens and nothing is pressed.
    const bare = new PaneCards({ pane: () => undefined, key: undefined, emit: () => undefined, base: () => 'm:x', turn: () => undefined });
    await bare.poll(true);
    expect(await bare.interrupt('i:t')).toBe(false);
  });

  it('stop: Escape once, journaled first, after a read that shows it working or its card\'s menu; nothing on an idle screen or a menu without a card', async () => {
    const f = fake({ working: true });
    expect(await f.cards.interrupt('i:o:t1')).toBe(true);
    expect(f.s.log).toEqual(['read', 'journal i:o:t1 escape', 'key escape']);
    f.s.log.length = 0;
    expect(await f.cards.interrupt('i:o:t2')).toBe(false);
    expect(f.s.log).toEqual(['read']);
    // A menu no card shows (a person's own picker, or not yet a card): nothing.
    f.s.menu = 'question';
    f.s.log.length = 0;
    expect(await f.cards.interrupt('i:o:t2')).toBe(false);
    expect(f.s.log).toEqual(['read']);
    await f.until(() => f.opened()[0]);
    f.s.log.length = 0;
    expect(await f.cards.interrupt('i:o:t2')).toBe(true);
    expect(f.s.log).toEqual(['read', 'journal i:o:t2 escape', 'key escape']);
    f.s.holds = false;
    f.s.working = true;
    f.s.log.length = 0;
    expect(await f.cards.interrupt('i:o:t3')).toBe(false);
    expect(f.s.log).toEqual([]);
  });

  it('the same text is not the same menu across a tool result or a turn: the card closes and the menu gets a fresh one; an answer then is refused before any key', async () => {
    let mark = 0;
    let turn = 'o:t1';
    const f = fake({ menu: 'bash' }, { mark: () => mark, turn: () => turn });
    const a = await f.until(() => f.opened()[0]);
    // A was answered in the terminal and an identical B shows before the next read: a tool result came between.
    mark = 1;
    f.s.log.length = 0;
    await expect(f.cards.respond(a.requestId, { kind: 'allow_once' })).rejects.toMatchObject({ code: 'stale_request', message: expect.stringContaining('a tool finished') });
    expect(f.s.log).toEqual(['read']);
    const b = await f.until(() => f.opened()[1]);
    expect(b.requestId).not.toBe(a.requestId);
    // Polled across a tool result: the card closes and a fresh one opens.
    mark = 2;
    const c = await f.until(() => f.opened()[2]);
    expect(f.resolved()).toEqual([a.requestId, b.requestId]);
    // Its turn ended: refused before any key.
    turn = 'o:t2';
    f.s.log.length = 0;
    await expect(f.cards.respond(c.requestId, { kind: 'allow_once' })).rejects.toMatchObject({ code: 'stale_request', message: expect.stringContaining('its turn ended') });
    expect(f.s.log).toEqual(['read']);
    expect(f.s.chosen).toEqual([]);
  });

  it('after a restart: the card the cursor names is kept while the same menu shows (no second card), resolved when another shows', async () => {
    const f = fake({ menu: 'bash' });
    const first = await f.until(() => f.opened()[0]);
    const g = fake({ menu: 'bash' });
    g.cards.restore({ requestId: first.requestId, fp: f.cards.card!.fp, turnId: 'o:t1' });
    for (let i = 0; i < 8; i += 1) (await g.cards.poll(true), await sleep(6));
    expect(g.opened()).toEqual([]);
    expect(g.cards.card?.requestId).toBe(first.requestId);
    await g.cards.respond(first.requestId, { kind: 'allow_once' });
    expect(g.s.chosen).toEqual([1]);

    const h = fake({ menu: 'bash-rm' });
    h.cards.restore({ requestId: first.requestId, fp: f.cards.card!.fp });
    await h.until(() => h.opened()[0]);
    expect(h.resolved()).toEqual([first.requestId]);

    // A key of its answer was journaled before the restart: the card is not kept (the host was told `unknown`); the menu gets a fresh one.
    const k = fake({ menu: 'bash' }, { keyed: (cid) => cid === `r:${first.requestId}` });
    k.cards.restore({ requestId: first.requestId, fp: f.cards.card!.fp, turnId: 'o:t1' });
    const fresh = await k.until(() => k.opened()[0]);
    expect(k.resolved()).toEqual([first.requestId]);
    expect(fresh.requestId).not.toBe(first.requestId);
  });

  it('Antigravity (agy) cards, stop, feedback suppression, and launch trust helper #OV-5', async () => {
    const rule = '─'.repeat(70);
    const agyFileAccess = (cursor: 1 | 2 = 1) =>
      [
        'File access',
        rule,
        '',
        'Read: /work/sample/notes.md',
        '',
        'Allow access to this file?',
        `${cursor === 1 ? '> ' : '  '}1. Yes, allow access`,
        `${cursor === 2 ? '> ' : '  '}2. No, deny access`,
        '',
        '  ↑/↓ Navigate · enter Confirm',
        'esc to cancel                                              sample-model · high',
      ].join('\n');
    const agyQuestion = (cursor: 1 | 2 | 3 = 1) =>
      [
        'Question',
        rule,
        '',
        'Question 1/1: Pick a color',
        '',
        `${cursor === 1 ? '> ' : '  '}1. Red`,
        `${cursor === 2 ? '> ' : '  '}2. Blue`,
        `${cursor === 3 ? '> ' : '  '}3. Write-in...`,
        '',
        '  ↑/↓ Navigate · enter Select · esc Skip',
        'esc to cancel                                              sample-model · high',
      ].join('\n');
    const agyWorking = ['⣷  Running command...', rule, '> ', rule, 'esc to cancel                                              sample-model · high'].join('\n');
    const agyFeedback = [" How's the CLI experience so far? Help us improve:", ' [1] Good  [2] Fine  [3] Bad  [0] Skip', '', '? for shortcuts'].join('\n');
    const agyTrust = (cursor: 1 | 2 = 1) =>
      [
        'Accessing workspace:',
        '',
        '/work/sample-project',
        '',
        'Do you trust the contents of this project?',
        '',
        `${cursor === 1 ? '> ' : '  '}Yes, I trust this folder`,
        `${cursor === 2 ? '> ' : '  '}No, exit`,
        '',
        '  ↑/↓ Navigate · enter Confirm',
      ].join('\n');

    // 1. File access deny navigates to option 2 + Enter (NOT Escape).
    let mode: 'fa' | 'q' | 'working' | 'feedback' | 'trust' | 'idle' = 'fa';
    let cur: 1 | 2 | 3 = 1;
    const pressed: PaneKey[] = [];
    const journaled: [string, PaneKey][] = [];
    const events: HarnessEvent[] = [];
    const pane: InputPane = {
      where: () => 'herdr w1:p2',
      read: async () =>
        mode === 'fa' ? agyFileAccess(cur as 1 | 2) : mode === 'q' ? agyQuestion(cur) : mode === 'working' ? agyWorking : mode === 'feedback' ? agyFeedback : mode === 'trust' ? agyTrust(cur as 1 | 2) : `${rule}\n> \n${rule}\n? for shortcuts`,
      status: async () => (mode === 'working' ? 'working' : mode === 'idle' ? 'idle' : 'blocked'),
      paste: async () => true,
      enter: async () => true,
      holds: async () => true,
      key: async (k) => {
        pressed.push(k);
        if (k === 'down') cur = Math.min(3, cur + 1) as 1 | 2 | 3;
        else if (k === 'up') cur = Math.max(1, cur - 1) as 1 | 2 | 3;
        else if (k === 'enter' || k === 'escape') mode = 'idle';
        return true;
      },
    };
    const cards = new PaneCards({
      kind: 'agy',
      pane: () => pane,
      key: (cid, k) => journaled.push([cid, k]),
      emit: (e) => events.push(...e),
      base: () => 'm:ag1',
      turn: () => 'o:t1',
      pace: { readEveryMs: 5, stableMs: 10, quietMs: 25 },
    });
    const waitOpened = async () => {
      for (let i = 0; i < 40; i += 1) {
        await cards.poll(true);
        const found = events.filter((e) => e.body.t === 'request.opened');
        if (found.length) return found.at(-1)!.body as Extract<HarnessEvent['body'], { t: 'request.opened' }>;
        await sleep(5);
      }
      throw new Error('card did not open');
    };
    const faReq = await waitOpened();
    expect(faReq).toMatchObject({ kind: 'tool_approval', title: 'Antigravity asks in herdr w1:p2: Allow access to this file?', allowedDecisions: ['allow_once', 'deny'] });
    await cards.respond(faReq.requestId, { kind: 'deny' });
    expect(pressed).toEqual(['down', 'enter']);
    expect(journaled.map(([, k]) => k)).toEqual(['down', 'enter']);

    // 2. Question deny uses Escape (`esc Skip`).
    await sleep(30);
    events.length = 0;
    pressed.length = 0;
    mode = 'q';
    cur = 1;
    const qReq = await waitOpened();
    expect(qReq).toMatchObject({ kind: 'question', allowedDecisions: ['answer', 'deny'] });
    await cards.respond(qReq.requestId, { kind: 'deny' });
    expect(pressed).toEqual(['escape']);

    // 3. Feedback survey sets feedbackVisible and never opens a card.
    await sleep(30);
    events.length = 0;
    mode = 'feedback';
    for (let i = 0; i < 6; i += 1) (await cards.poll(true), await sleep(6));
    expect(cards.feedbackVisible).toBe(true);
    expect(events.filter((e) => e.body.t === 'request.opened')).toEqual([]);

    // 4. Stop presses Escape on `esc to cancel` working screen and refuses when idle or on feedback.
    pressed.length = 0;
    expect(await cards.interrupt('i:t1')).toBe(false);
    mode = 'working';
    expect(await cards.interrupt('i:t1')).toBe(true);
    expect(pressed).toEqual(['escape']);

    // 5. Launch trust auto-answer walks cursor to Yes and presses Enter, journaled first.
    pressed.length = 0;
    journaled.length = 0;
    mode = 'trust';
    cur = 2;
    const trustRes = await answerLaunchPrompt({
      pane,
      kind: 'agy',
      key: (cid, k) => journaled.push([cid, k]),
      cid: 't:l1:fp',
      expectedFp: cards.card?.fp ?? (await import('../../src/observe/screen.js')).readTrustMenu('agy', agyTrust(2))!.menu.fp,
      targetOption: 1,
    });
    expect(trustRes).toBe('answered');
    expect(pressed).toEqual(['up', 'enter']);
    expect(journaled).toEqual([
      ['t:l1:fp', 'up'],
      ['t:l1:fp', 'enter'],
    ]);
  });

  it('Codex cards, stop, and launch trust: command/edit/question cards, Escape deny & stop, explicit option deny on trust, update prompt not auto-trusted #OV-5', async () => {
    const codexCmd = (cursor: 1 | 2 | 3 = 1) =>
      [
        '• Running npm test',
        '  Would you like to run the following command?',
        '  $ npm test',
        `${cursor === 1 ? '› ' : '  '}1. Yes, proceed (y)`,
        `${cursor === 2 ? '› ' : '  '}2. Yes, and don't ask again for commands that start with \`npm test\` (p)`,
        `${cursor === 3 ? '› ' : '  '}3. No, and tell Codex what to do differently (esc)`,
        '  Press enter to confirm or esc to cancel',
      ].join('\n');
    const codexEdit = (cursor: 1 | 2 | 3 = 1) =>
      [
        '  Would you like to make the following edits?',
        '  Destination: /work/sample-app/src/index.ts',
        `${cursor === 1 ? '› ' : '  '}1. Yes, proceed (y)`,
        `${cursor === 2 ? '› ' : '  '}2. Yes, allow for this session (a)`,
        `${cursor === 3 ? '› ' : '  '}3. No, and tell Codex what to do differently (esc)`,
        '  Press enter to confirm or esc to cancel',
      ].join('\n');
    const codexTrust = (cursor: 1 | 2 = 1) =>
      [
        '  Folder access',
        '  /work/sample-app',
        '',
        '  Trust this folder? Codex can read, edit, and run files here.',
        `${cursor === 1 ? '› ' : '  '}1. Trust and continue`,
        `${cursor === 2 ? '› ' : '  '}2. Back to Agent Command Center`,
        '  enter continue · esc back',
      ].join('\n');
    const codexWorking = ['• Working (2s • esc to interrupt)', '› Ask Codex to do anything', '  sample-model medium · ~/work/sample-app'].join('\n');
    const codexIdle = ['› Ask Codex to do anything', '  sample-model medium · ~/work/sample-app', '  ← for agents · ? for shortcuts'].join('\n');
    const codexModelPicker = ['  Select Model and Effort', '› 1. model-alpha', '  2. model-beta', '  enter select · esc back'].join('\n');

    let mode: 'cmd' | 'edit' | 'trust' | 'working' | 'picker' | 'idle' = 'cmd';
    let cur: 1 | 2 | 3 = 1;
    const pressed: PaneKey[] = [];
    const journaled: [string, PaneKey][] = [];
    const events: HarnessEvent[] = [];
    const pane: InputPane = {
      where: () => 'herdr w1:p3',
      read: async () =>
        mode === 'cmd'
          ? codexCmd(cur)
          : mode === 'edit'
            ? codexEdit(cur)
            : mode === 'trust'
              ? codexTrust(cur as 1 | 2)
              : mode === 'working'
                ? codexWorking
                : mode === 'picker'
                  ? codexModelPicker
                  : codexIdle,
      status: async () => (mode === 'working' ? 'working' : mode === 'idle' || mode === 'picker' ? 'idle' : 'blocked'),
      paste: async () => true,
      enter: async () => true,
      holds: async () => true,
      key: async (k) => {
        pressed.push(k);
        if (k === 'down') cur = Math.min(3, cur + 1) as 1 | 2 | 3;
        else if (k === 'up') cur = Math.max(1, cur - 1) as 1 | 2 | 3;
        else if (k === 'enter' || k === 'escape') mode = 'idle';
        return true;
      },
    };
    const cards = new PaneCards({
      kind: 'codex',
      pane: () => pane,
      key: (cid, k) => journaled.push([cid, k]),
      emit: (e) => events.push(...e),
      base: () => 'm:cx1',
      turn: () => 'o:t1',
      pace: { readEveryMs: 5, stableMs: 10, quietMs: 25 },
    });
    const waitOpened = async () => {
      for (let i = 0; i < 40; i += 1) {
        await cards.poll(true);
        const found = events.filter((e) => e.body.t === 'request.opened');
        if (found.length) return found.at(-1)!.body as Extract<HarnessEvent['body'], { t: 'request.opened' }>;
        await sleep(5);
      }
      throw new Error('card did not open');
    };

    // 1. Command approval deny presses Escape.
    const cmdReq = await waitOpened();
    expect(cmdReq).toMatchObject({ kind: 'tool_approval', title: 'Codex asks in herdr w1:p3: Would you like to run the following command?', allowedDecisions: ['allow_once', 'deny'] });
    await cards.respond(cmdReq.requestId, { kind: 'deny' });
    expect(pressed).toEqual(['escape']);

    // 2. Edit approval allow_session walks down + Enter.
    await sleep(30);
    events.length = 0;
    pressed.length = 0;
    mode = 'edit';
    cur = 1;
    const editReq = await waitOpened();
    expect(editReq).toMatchObject({ kind: 'file_change', allowedDecisions: ['allow_once', 'allow_session', 'deny'] });
    await cards.respond(editReq.requestId, { kind: 'allow_session' });
    expect(pressed).toEqual(['down', 'enter']);

    // 3. Stop presses Escape on working screen, refuses on idle or `/model` picker overlay without card.
    pressed.length = 0;
    mode = 'picker';
    expect(await cards.interrupt('i:t1')).toBe(false);
    expect(pressed).toEqual([]);
    mode = 'working';
    expect(await cards.interrupt('i:t1')).toBe(true);
    expect(pressed).toEqual(['escape']);

    // 4. Launch trust auto-answer walks cursor to option 1 and presses Enter, journaled first.
    pressed.length = 0;
    journaled.length = 0;
    mode = 'trust';
    cur = 2;
    const trustFp = (await import('../../src/observe/screen.js')).readTrustMenu('codex', codexTrust(2))!.menu.fp;
    const res = await answerLaunchPrompt({
      pane,
      kind: 'codex',
      key: (cid, k) => journaled.push([cid, k]),
      cid: 't:cx:fp',
      expectedFp: trustFp,
      targetOption: 1,
    });
    expect(res).toBe('answered');
    expect(pressed).toEqual(['up', 'enter']);
    expect(journaled).toEqual([
      ['t:cx:fp', 'up'],
      ['t:cx:fp', 'enter'],
    ]);
  });

  it('PaneCards cwd check, choiceless login cards, allowDeny: false continue prompts, agy dismiss-only notice, and answerLaunchPrompt #OV-5 #RQ-6', async () => {
    const rule = '─'.repeat(70);
    const fence = '╌'.repeat(70);
    const createOut = [
      rule,
      ' Create file',
      ' ../../other/out.txt',
      fence,
      '  1 hi',
      fence,
      ' Do you want to create out.txt?',
      ' ❯ 1. Yes',
      '   2. No',
      ' Esc to cancel',
    ].join('\n');
    const loginScreen = [
      ' Claude Code can be used with your Claude subscription.',
      ' Select login method:',
      ' ❯ 1. Claude account with subscription',
      '   2. Anthropic Console account',
    ].join('\n');
    const continueScreen = [
      ' Security notes:',
      ' 1. Review actions carefully.',
      ' Press Enter to continue…',
    ].join('\n');
    const bypassScreen = (cur: 1 | 2) =>
      [
        rule,
        '  WARNING: Claude Code running in Bypass Permissions mode',
        '  Proceed with caution.',
        `  ${cur === 1 ? '❯' : ' '} No, exit`,
        `  ${cur === 2 ? '❯' : ' '} Yes, I accept`,
        '  Enter to confirm · Esc to cancel',
      ].join('\n');

    let screen: 'createOut' | 'login' | 'continue' | 'bypass' | 'idle' = 'createOut';
    let cur: 1 | 2 = 1;
    const pressed: PaneKey[] = [];
    const journaled: [string, PaneKey][] = [];
    const events: HarnessEvent[] = [];
    const pane: InputPane = {
      where: () => 'herdr w1:p4',
      read: async () =>
        screen === 'createOut' ? createOut : screen === 'login' ? loginScreen : screen === 'continue' ? continueScreen : screen === 'bypass' ? bypassScreen(cur) : idleScreen(),
      status: async () => (screen === 'idle' ? 'idle' : 'blocked'),
      paste: async () => true,
      enter: async () => true,
      holds: async () => true,
      key: async (k) => {
        pressed.push(k);
        if (k === 'down') cur = 2;
        else if (k === 'up') cur = 1;
        else if (k === 'enter' || k === 'escape') screen = 'idle';
        return true;
      },
    };
    const cards = new PaneCards({
      kind: 'claude-code',
      cwd: () => '/workspace/app',
      pane: () => pane,
      key: (cid, k) => journaled.push([cid, k]),
      emit: (e) => events.push(...e),
      base: () => 'm:p1',
      turn: () => 'o:t1',
      pace: { readEveryMs: 5, stableMs: 10, quietMs: 25 },
    });
    const waitOpened = async () => {
      for (let i = 0; i < 40; i += 1) {
        await cards.poll(true);
        const found = events.filter((e) => e.body.t === 'request.opened');
        if (found.length) return found.at(-1)!.body as Extract<HarnessEvent['body'], { t: 'request.opened' }>;
        await sleep(5);
      }
      throw new Error('card did not open');
    };

    // 1. Outside-workspace file_change via `cwd` -> elevated: true -> high risk.
    const fileCard = await waitOpened();
    expect(fileCard).toMatchObject({ kind: 'file_change', risk: { writes: true, elevated: true }, defaultDeny: true });
    expect(classifyRequestRisk(fileCard)).toBe('high');
    await cards.respond(fileCard.requestId, { kind: 'allow_once' });
    expect(pressed).toEqual(['enter']);

    // 2. Login menu -> choiceless card (`allowedDecisions: []`), respond rejects without pressing keys.
    await sleep(30);
    events.length = 0;
    pressed.length = 0;
    screen = 'login';
    const loginCard = await waitOpened();
    expect(loginCard).toMatchObject({ kind: 'question', allowedDecisions: [], allowAlways: false, defaultDeny: false });
    expect(loginCard.title).toContain('needs you at the terminal in herdr w1:p4');
    await expect(cards.respond(loginCard.requestId, { kind: 'deny' })).rejects.toMatchObject({ code: 'decision_unavailable' });
    expect(pressed).toEqual([]);

    // 3. Continue prompt (`allowDeny: false`) -> allowedDecisions: ['answer'] only, deny rejected, answer presses Enter.
    await sleep(30);
    events.length = 0;
    pressed.length = 0;
    screen = 'continue';
    const contCard = await waitOpened();
    expect(contCard).toMatchObject({ kind: 'question', allowedDecisions: ['answer'], defaultDeny: false });
    await expect(cards.respond(contCard.requestId, { kind: 'deny' })).rejects.toMatchObject({ code: 'decision_unavailable' });
    expect(pressed).toEqual([]);
    events.length = 0;
    const contCard2 = await waitOpened();
    await cards.respond(contCard2.requestId, { kind: 'answer', answers: { menu: 'Continue' } });
    expect(pressed).toEqual(['enter']);

    // 4. General `answerLaunchPrompt` walks cursor over any launch menu matching `expectedFp` and `targetOption`.
    pressed.length = 0;
    journaled.length = 0;
    screen = 'bypass';
    cur = 1;
    const bypassFp = readMenu('claude-code', bypassScreen(1))!.fp;
    const launchRes = await answerLaunchPrompt({
      pane,
      kind: 'claude-code',
      key: (cid, k) => journaled.push([cid, k]),
      cid: 'l:b1:fp',
      expectedFp: bypassFp,
      targetOption: 2,
    });
    expect(launchRes).toBe('answered');
    expect(pressed).toEqual(['down', 'enter']);
    expect(journaled).toEqual([
      ['l:b1:fp', 'down'],
      ['l:b1:fp', 'enter'],
    ]);

    // 5. Defense-in-depth: answerLaunchPrompt never presses keys on a login screen, and interrupt never sends escape to login or allowDeny: false prompts.
    pressed.length = 0;
    screen = 'login';
    const loginFp = readMenu('claude-code', loginScreen)!.fp;
    expect(
      await answerLaunchPrompt({
        pane,
        kind: 'claude-code',
        key: (cid, k) => journaled.push([cid, k]),
        cid: 'l:login:fp',
        expectedFp: loginFp,
        targetOption: 1,
      }),
    ).toBe('stale');
    expect(pressed).toEqual([]);
    await sleep(30);
    events.length = 0;
    await waitOpened();
    expect(await cards.interrupt('i:login')).toBe(false);
    expect(pressed).toEqual([]);
  });
});
