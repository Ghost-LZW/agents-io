import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readClaudeMenu, readClaudeScreen } from '../../src/observe/screen.js';
import { cardBody, optionOf } from '../../src/observe/cards.js';
import { idleScreen, menuScreen, workingScreen } from './menus.js';

/*
 * Claude Code's menus read from its screen (docs/design/observe-only §6, increment 5; #OV-5, #OV-10):
 * pure, on hand-written screens (`menus.ts`). A permission menu's options map to the decisions they
 * are; anything else numbered is a question; a list that is not a live menu is never one.
 */

describe('menus as cards: reading the screen (observe-only §6) #OV-5', () => {
  it('a Bash permission menu: header, what it runs, the question, three options with their decisions; the cursor is not in the fingerprint #OV-5', () => {
    const m = readClaudeMenu(menuScreen('bash'))!;
    expect(m).toMatchObject({ kind: 'permission', target: 'tool', header: 'Bash command', preview: 'ls -la src\nList the source files', title: 'Do you want to proceed?', cursor: 1 });
    // Its "don't ask again" is a rule Claude Code keeps in its settings beyond the session: left to the terminal.
    expect(m.options.map((o) => [o.n, o.role, o.held])).toEqual([
      [1, 'allow_once', undefined],
      [2, 'allow_session', 'persists'],
      [3, 'deny', undefined],
    ]);
    const moved = readClaudeMenu(menuScreen('bash', 2))!;
    expect(moved.cursor).toBe(2);
    expect(moved.fp).toBe(m.fp);
    // Another command is another menu.
    expect(readClaudeMenu(menuScreen('bash-rm'))!.fp).not.toBe(m.fp);
    // The input guard sees a dialog there too.
    expect(readClaudeScreen(menuScreen('bash')).kind).toBe('dialog');
  });

  it('an edit menu in a rounded box is a file change; a question with descriptions is a question; a Yes/No menu has no allow_session #OV-5', () => {
    const e = readClaudeMenu(menuScreen('edit'))!;
    expect(e).toMatchObject({ kind: 'permission', target: 'file', header: 'Edit file', title: 'Do you want to make this edit to app.ts?' });
    expect(e.options.map((o) => o.role)).toEqual(['allow_once', 'allow_session', 'deny']);
    expect(e.options.some((o) => o.held)).toBe(false);
    const q = readClaudeMenu(menuScreen('question', 2))!;
    expect(q).toMatchObject({ kind: 'question', header: '☐ Color', title: 'Which color should the button be?', cursor: 2 });
    expect(q.options).toEqual([
      { n: 1, label: 'Red', description: 'Warm and loud' },
      { n: 2, label: 'Blue', description: 'Calm' },
      { n: 3, label: 'Type something.', held: 'free_text' },
    ]);
    // A plan's approval: a question; its mode-changing choice is left to the terminal.
    const plan = readClaudeMenu(menuScreen('plan'))!;
    expect(plan).toMatchObject({ kind: 'question', header: 'Ready to code?', title: 'Would you like to proceed?' });
    expect(plan.options.map((o) => o.held)).toEqual(['mode', undefined, undefined]);
    expect(readClaudeMenu(menuScreen('yes-no'))!.options.map((o) => o.role)).toEqual(['allow_once', 'deny']);
  });

  it('never a menu: an answer’s numbered list above the idle box, a box holding a list, a working screen, no cursor, a multi-select #OV-5', () => {
    const list = ['⏺ Steps:', '  1. Build', '  2. Test', '  3. Ship', ''].join('\n');
    expect(readClaudeMenu(`${list}\n${idleScreen()}`)).toBeUndefined();
    expect(readClaudeMenu(idleScreen('❯ 1. one\n  2. two'))).toBeUndefined();
    // The newer prompt mark is the menu's cursor glyph: a person typing a list in the box is still the box.
    const rule = '─'.repeat(60);
    expect(readClaudeMenu(['⏺ done', '', rule, '❯ 1. one', '  2. two', rule, '  ? for shortcuts'].join('\n'))).toBeUndefined();
    expect(readClaudeMenu(workingScreen())).toBeUndefined();
    expect(readClaudeMenu(menuScreen('bash').replace('❯ 1.', '  1.'))).toBeUndefined();
    expect(readClaudeMenu(menuScreen('question').replace('1. Red', '1. [ ] Red').replace('2. Blue', '2. [ ] Blue'))).toBeUndefined();
    expect(readClaudeMenu(`${menuScreen('bash')}\n✻ Thinking… (esc to interrupt)`)).toBeUndefined();
  });

  it('the card: a permission menu offers the decisions it has (allow_session only for a "during this session" one); a question is answered by option; held options only named; only the verdict, never the raw screen #OV-10', () => {
    const m = readClaudeMenu(menuScreen('bash'))!;
    const card = cardBody('m:k:1', m, 'herdr w1:p1');
    expect(card).toMatchObject({
      kind: 'tool_approval',
      title: 'Claude Code asks in herdr w1:p1: Do you want to proceed?',
      inputPreview: 'Bash command\nls -la src\nList the source files',
      heldOptions: [{ label: "Yes, and don't ask again for ls commands in /work", why: 'kept_beyond_session' }],
      allowedDecisions: ['allow_once', 'deny'],
      allowAlways: false,
      defaultDeny: false,
    });
    expect(card.questions![0]!.options!.map((o) => o.label)).toEqual(['Yes', 'No, and tell Claude what to do differently (esc)']);
    expect(JSON.stringify(card)).not.toContain('Welcome to Claude Code');
    const edit = cardBody('m:k:2', readClaudeMenu(menuScreen('edit'))!, 'w');
    expect(edit).toMatchObject({ kind: 'file_change', risk: { writes: true }, allowedDecisions: ['allow_once', 'allow_session', 'deny'], allowAlways: true });
    expect(edit.questions![0]!.options![1]).toEqual({ label: 'Yes, allow all edits during this session (shift+tab)', description: "for the rest of Claude Code's session: every edit, not only this one" });
    expect(cardBody('m:k:3', readClaudeMenu(menuScreen('yes-no'))!, 'w')).toMatchObject({ allowedDecisions: ['allow_once', 'deny'], allowAlways: false });
    const q = readClaudeMenu(menuScreen('question'))!;
    const qc = cardBody('m:k:4', q, 'w');
    expect(qc).toMatchObject({ kind: 'question', allowedDecisions: ['answer', 'deny'], allowAlways: false });
    expect(qc.questions![0]!.options!.map((o) => o.label)).toEqual(['Red', 'Blue']);
    expect(qc.heldOptions).toEqual([{ label: 'Type something.', why: 'free_text' }]);
    expect(qc.inputPreview ?? '').not.toContain('Type something.');
    expect(optionOf(q, { kind: 'answer', answers: { menu: 'blue' } })).toBe(2);
    expect(optionOf(q, { kind: 'answer', answers: { menu: '2' } })).toBe(2);
    expect(() => optionOf(q, { kind: 'answer', answers: { menu: '3' } })).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));
    expect(() => optionOf(q, { kind: 'answer', answers: { menu: 'Type something.' } })).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));
    const plan = readClaudeMenu(menuScreen('plan'))!;
    expect(cardBody('m:k:5', plan, 'w').questions![0]!.options!.map((o) => o.label)).toEqual(['Yes, and manually approve edits', 'No, keep planning']);
    expect(() => optionOf(plan, { kind: 'answer', answers: { menu: '1' } })).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));
    expect(optionOf(q, { kind: 'deny' })).toBe('escape');
    expect(() => optionOf(q, { kind: 'answer', answers: { menu: 'Green' } })).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));
    expect(() => optionOf(q, { kind: 'allow_once' })).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));
    expect(() => optionOf(readClaudeMenu(menuScreen('yes-no'))!, { kind: 'allow_session' })).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));
    expect(() => optionOf(m, { kind: 'allow_session' })).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));
    expect(optionOf(readClaudeMenu(menuScreen('edit'))!, { kind: 'allow_session' })).toBe(2);
  });

  it('with colours (pane read --ansi, as Claude Code 2.1 draws it): its dim suggested prompt in the empty box is no typing; plain text there is #OV-4', () => {
    const rule = '\x1b[2m' + '─'.repeat(60) + '\x1b[0m';
    const footer = '  ⏸ manual mode on · ? for shortcuts';
    const suggested = ['', rule, '❯\u00a0\x1b[0m\x1b[2mcat when.txt\x1b[0m', rule, footer].join('\n');
    expect(readClaudeScreen(suggested)).toEqual({ kind: 'idle', box: '', suggestion: 'cat when.txt' });
    const typed = ['', rule, '❯\u00a0\x1b[0mwhat can you do', rule, footer].join('\n');
    expect(readClaudeScreen(typed)).toEqual({ kind: 'idle', box: 'what can you do' });
    const empty = ['', rule, '❯\u00a0\x1b[0m', rule, footer].join('\n');
    expect(readClaudeScreen(empty)).toEqual({ kind: 'idle', box: '' });
  });

  it('a real Claude Code 2.1 Bash menu (captured from herdr, with and without colours) is a permission card: Yes once, the project rule and auto mode left to the terminal, No; the same fingerprint either way #OV-5', () => {
    const at = (f: string) => readFileSync(new URL(`../fixtures/screens/claude-2.1-bash-menu.${f}.txt`, import.meta.url), 'utf8');
    for (const f of ['plain', 'ansi']) {
      expect(readClaudeScreen(at(f)).kind).toBe('dialog');
      const m = readClaudeMenu(at(f))!;
      expect(m).toMatchObject({ kind: 'permission', target: 'tool', header: 'Bash command', title: 'Do you want to proceed?', cursor: 1 });
      expect(m.options.map((o) => [o.n, o.role, o.held])).toEqual([
        [1, 'allow_once', undefined],
        [2, 'allow_session', 'persists'],
        [3, undefined, 'mode'],
        [4, 'deny', undefined],
      ]);
      expect(m.preview).toContain('date >> when.txt');
    }
    expect(readClaudeMenu(at('ansi'))!.fp).toBe(readClaudeMenu(at('plain'))!.fp);
  });
});
