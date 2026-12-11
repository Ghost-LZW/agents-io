import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import { PaneCards } from '../../src/observe/cards.js';
import type { InputPane } from '../../src/observe/pane.js';
import { promptQuestion, readMenu, readScreen, type ScreenKind } from '../../src/observe/screen.js';
import { ScreenWatch } from '../../src/observe/watch.js';
import { idleScreen, workingScreen } from './menus.js';

/*
 * A choiceless "waiting for an answer in its terminal" request is opened only when the harness asks
 * the person something (docs/CONFIRMATIONS.md, `terminal`). The screens under
 * fixtures/screens/not-asking/ were recorded from the real terminals (`tmux capture-pane -e`; the
 * account, model names and paths replaced): agy's `/` command list and `@` mention list (idle and
 * while it works), agy working, and Claude Code's and Codex's own `/` lists. None of them asks.
 *
 * What went wrong before: agy draws `↑/↓ Navigate · enter Select · tab Complete` under its box for
 * a completion list, the same `↑/↓ Navigate` it draws under a question, so the screen read as a
 * dialog no menu parser knew; that opened a choiceless request whose body was the screen's bottom
 * lines. And herdr's own `blocked` was taken as it came, whatever the screen showed.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SCREENS = resolve(HERE, '../fixtures/screens');
const notAsking = (f: string) => readFileSync(resolve(SCREENS, 'not-asking', f), 'utf8');
const screen = (f: string) => readFileSync(resolve(SCREENS, f), 'utf8');

const NOT_ASKING: Array<[ScreenKind, string]> = [
  ['agy', 'agy-slash-menu.ansi.txt'],
  ['agy', 'agy-slash-menu-working.ansi.txt'],
  ['agy', 'agy-mention-list-working.ansi.txt'],
  ['agy', 'agy-working.ansi.txt'],
  ['claude-code', 'claude-slash-menu.ansi.txt'],
  ['codex', 'codex-slash-menu.ansi.txt'],
];

/** A pane whose screen the test sets; herdr's status is passed to the watch directly. */
function rig(kind: ScreenKind, first: string) {
  let raw = first;
  const emitted: HarnessEvent[] = [];
  const pane: InputPane = {
    where: () => 'herdr w1:p1',
    read: async () => raw,
    status: async () => 'blocked',
    holds: async () => true,
    paste: async () => true,
    enter: async () => true,
    key: async () => true,
  };
  const cards = new PaneCards({ kind, pane: () => pane, key: () => undefined, emit: (e) => emitted.push(...e), base: () => 'm:c', turn: () => 't-1', pace: { readEveryMs: 1, stableMs: 1, quietMs: 1 } });
  let n = 0;
  const watch = new ScreenWatch({
    kind,
    cards,
    takesCards: () => true,
    hasPane: () => true,
    turnId: () => 't-1',
    where: () => 'herdr w1:p1',
    mintBase: () => `b:c:t-1:${++n}`,
    emit: (e) => emitted.push(...e),
    idleWatchMs: 1,
  });
  /** Polls as the session loop does (herdr's word given), long enough for reads and the grace. */
  const run = async (herdrBlocked: boolean) => {
    for (let i = 0; i < 12; i += 1) {
      await watch.poll(true, herdrBlocked);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const opened = () => emitted.filter((e) => e.body.t === 'request.opened').map((e) => e.body as { requestId: string; allowedDecisions: string[]; questions?: Array<{ text: string }> });
  const resolved = () => emitted.filter((e) => e.body.t === 'request.resolved').map((e) => (e.body as { requestId: string }).requestId);
  return { set: (s: string) => (raw = s), run, opened, resolved, watch, cards };
}

describe('a screen that asks nothing is no block (docs/CONFIRMATIONS.md `terminal`) #OV-5 #OV-10', () => {
  it('reads the recorded completion lists, menus of commands and working screens as asking nothing', () => {
    for (const [kind, f] of NOT_ASKING) {
      const sc = readScreen(kind, notAsking(f));
      expect(sc.kind === 'idle' || sc.kind === 'working' || (sc.kind === 'dialog' && sc.nav === true), `${f}: ${JSON.stringify(sc)}`).toBe(true);
      expect(readMenu(kind, notAsking(f)), f).toBeUndefined();
    }
    // agy's lists are its own navigation (nothing typed into them, nothing asked).
    expect(readScreen('agy', notAsking('agy-slash-menu.ansi.txt'))).toEqual({ kind: 'dialog', nav: true });
    expect(readScreen('agy', notAsking('agy-slash-menu-working.ansi.txt'))).toEqual({ kind: 'dialog', nav: true });
    expect(readScreen('agy', notAsking('agy-mention-list-working.ansi.txt'))).toEqual({ kind: 'dialog', nav: true });
    expect(readScreen('agy', notAsking('agy-working.ansi.txt'))).toEqual({ kind: 'working' });
  });

  it('opens no request for any of them, whether herdr says blocked or not (the reproduction of the false card)', async () => {
    for (const [kind, f] of NOT_ASKING) {
      for (const herdrBlocked of [false, true]) {
        const r = rig(kind, notAsking(f));
        await r.run(herdrBlocked);
        expect(r.opened(), `${f} (herdr blocked: ${herdrBlocked})`).toEqual([]);
        expect(r.cards.hasUnrecognizedDialog).toBe(false);
        r.cards.close();
      }
    }
  });

  it('a Claude Code session idle at its box while herdr still says blocked (its "waiting for your input" notice) opens nothing', async () => {
    const r = rig('claude-code', idleScreen());
    await r.run(true);
    expect(r.opened()).toEqual([]);
    r.cards.close();
  });

  it('agy\'s real confirmations stay what they are: a card where a menu is read, never navigation', () => {
    for (const f of ['agy-question.txt', 'agy-folder-trust.txt']) {
      const sc = readScreen('agy', screen(f));
      expect(sc, f).toEqual({ kind: 'dialog' });
      expect(readMenu('agy', screen(f)), f).toBeDefined();
    }
  });

  it('an agy prompt no menu parser reads still opens the choiceless request, with its question in words and no screen lines', async () => {
    const rule = '─'.repeat(70);
    const prompt = ['● Running (deploy) (ctrl+o to expand)', '', 'Deploy', rule, '', 'Roll out to the canary region now?', '', '  [y] yes   [n] no', '', '  ↑/↓ Navigate · enter Confirm'].join('\n');
    const r = rig('agy', prompt);
    await r.run(true);
    const [req] = r.opened();
    expect(req).toBeDefined();
    expect(req!.allowedDecisions).toEqual([]);
    expect(req!.questions![0]!.text).toBe('Roll out to the canary region now?\n\nAnswer it in its terminal (herdr w1:p1).');
    r.cards.close();
  });

  it('a block that ends closes its request: answered, the screen goes to working, idle or a list, even with herdr still saying blocked', async () => {
    const rule = '─'.repeat(70);
    const prompt = ['Deploy', rule, '', 'Roll out to the canary region now?', '', '  [y] yes   [n] no', '', '  ↑/↓ Navigate · enter Confirm'].join('\n');
    for (const [kind, after] of [
      ['agy', notAsking('agy-working.ansi.txt')],
      ['agy', notAsking('agy-slash-menu-working.ansi.txt')],
      ['claude-code', workingScreen()],
      ['claude-code', idleScreen()],
    ] as Array<[ScreenKind, string]>) {
      const r = rig(kind, kind === 'agy' ? prompt : prompt.replace('  ↑/↓ Navigate · enter Confirm', ' Enter to confirm · Esc to cancel'));
      await r.run(true);
      const [req] = r.opened();
      expect(req, kind).toBeDefined();
      r.set(after);
      await r.run(true);
      expect(r.resolved()).toEqual([req!.requestId]);
      expect(r.watch.blocked).toBeUndefined();
      expect(r.opened()).toHaveLength(1);
      r.cards.close();
    }
  });
});

describe('the question in words (promptQuestion) #OV-10', () => {
  it('is the line that asks, or tells what to do, never the footer, the person\'s own words or a list', () => {
    expect(promptQuestion('agy', screen('agy-question.txt'))).toBe('Question 1/1: Which color do you prefer?');
    expect(promptQuestion('claude-code', ['─'.repeat(50), ' Pick a colour theme for this session?', '   light   dark', '', ' Enter to confirm · Esc to cancel'].join('\n'))).toBe('Pick a colour theme for this session?');
    expect(promptQuestion('claude-code', ['Sign in required', '─'.repeat(50), 'Visit https://example.test/auth to continue'].join('\n'))).toBe('Visit https://example.test/auth to continue');
    // Nothing asks: no question (the request then says only where to answer).
    for (const [kind, f] of NOT_ASKING) expect(promptQuestion(kind, notAsking(f)), f).toBeUndefined();
    // Bounded to one short line.
    const long = `Do you want to ${'really '.repeat(60)}proceed?`;
    const q = promptQuestion('agy', ['─'.repeat(50), long, '  ↑/↓ Navigate · enter Confirm'].join('\n'))!;
    expect(q.length).toBeLessThanOrEqual(200);
    expect(q).not.toContain('\n');
  });

  it('a prompt that asks nothing in words gets a short statement, never the screen', async () => {
    const r = rig('claude-code', ['─'.repeat(50), '   light      dark      high contrast', '', ' Enter to confirm · Esc to cancel'].join('\n'));
    await r.run(true);
    const [req] = r.opened();
    expect(req!.questions![0]!.text).toBe('Claude Code is waiting for an answer in its terminal (herdr w1:p1).');
    r.cards.close();
  });
});
