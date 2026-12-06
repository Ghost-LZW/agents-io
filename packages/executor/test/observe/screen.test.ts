import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  extractUnrecognizedPrompt,
  isFeedbackPrompt,
  readAgyMenu,
  readAgyScreen,
  readClaudeMenu,
  readClaudeScreen,
  readTrustMenu,
} from '../../src/observe/screen.js';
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

  it('Antigravity (agy) screens: trust prompt, File access, Create file, Run command, Question, feedback survey never surfaced, and ANSI 38;5;8 placeholder #OV-4 #OV-5 #OV-10', () => {
    const rule = '─'.repeat(70);

    // 1. Folder trust prompt (unnumbered `>` list under `↑/↓ Navigate · enter Confirm`).
    const trustScreen = [
      'Accessing workspace:',
      '',
      '/work/sample-project',
      '',
      'Do you trust the contents of this project?',
      '',
      'Antigravity CLI requires permission to read, edit, and execute files here.',
      '',
      '> Yes, I trust this folder',
      '  No, exit',
      '',
      '  ↑/↓ Navigate · enter Confirm',
      '                                                          auto · sample-model · high',
    ].join('\n');
    expect(readAgyScreen(trustScreen).kind).toBe('dialog');
    const trustMenu = readAgyMenu(trustScreen)!;
    expect(trustMenu).toMatchObject({ kind: 'question', trust: true, denyKey: 'option', title: 'Do you trust the contents of this project?', cursor: 1 });
    expect(trustMenu.options.map((o) => o.label)).toEqual(['Yes, I trust this folder', 'No, exit']);
    expect(readTrustMenu('agy', trustScreen)).toMatchObject({ acceptOption: 1 });
    expect(optionOf(trustMenu, { kind: 'answer', answers: { menu: 'Yes, I trust this folder' } }, 'agy')).toBe(1);
    expect(optionOf(trustMenu, { kind: 'deny' }, 'agy')).toBe(2);

    // 2. File access prompt (numbered `>` list, read-only tool approval, never writes: true).
    const fileAccess = [
      'File access',
      rule,
      '',
      'Read: /work/other/notes.md',
      '',
      'Allow access to this file?',
      '> 1. Yes, allow access',
      '  2. No, deny access',
      '',
      '  ↑/↓ Navigate · enter Confirm',
      'esc to cancel                                                      sample-model · high',
    ].join('\n');
    expect(readAgyScreen(fileAccess).kind).toBe('dialog');
    const fa = readAgyMenu(fileAccess)!;
    expect(fa).toMatchObject({ kind: 'permission', target: 'tool', denyKey: 'option', header: 'File access', preview: 'Read: /work/other/notes.md', title: 'Allow access to this file?', cursor: 1 });
    expect(fa.options.map((o) => [o.n, o.role, o.held])).toEqual([
      [1, 'allow_once', undefined],
      [2, 'deny', undefined],
    ]);
    const faCard = cardBody('m:k:fa', fa, 'herdr w1:p2', 'agy');
    expect(faCard).toMatchObject({
      kind: 'tool_approval',
      title: 'Antigravity asks in herdr w1:p2: Allow access to this file?',
      inputPreview: 'File access\nRead: /work/other/notes.md',
      risk: {},
      allowedDecisions: ['allow_once', 'deny'],
      allowAlways: false,
    });
    expect(optionOf(fa, { kind: 'allow_once' }, 'agy')).toBe(1);
    expect(optionOf(fa, { kind: 'deny' }, 'agy')).toBe(2);

    // 3. Create file prompt: `esc to cancel` footer stays visible, still recognised as dialog (not working), writes: true.
    const createFile = [
      'Create file',
      rule,
      '',
      '/work/sample-project/hello.txt  +1',
      '  1  +  hello',
      '',
      'Allow creation of this file?',
      '> 1. Yes, allow creation',
      '  2. No, deny creation',
      '',
      '  ↑/↓ Navigate · f full diff',
      'esc to cancel                                                      sample-model · high',
    ].join('\n');
    expect(readAgyScreen(createFile).kind).toBe('dialog');
    const cf = readAgyMenu(createFile)!;
    expect(cf).toMatchObject({ kind: 'permission', target: 'file', header: 'Create file', title: 'Allow creation of this file?' });
    expect(cardBody('m:k:cf', cf, 'herdr w1:p2', 'agy')).toMatchObject({ kind: 'file_change', risk: { writes: true }, allowedDecisions: ['allow_once', 'deny'] });

    // 4. Command permission prompt with conversation-scoped allow, persistent allow, auto mode, free-text, and deny.
    const runCmd = [
      'Run command',
      rule,
      '',
      'npm test',
      '',
      'Run this command?',
      '> 1. Yes, proceed',
      "  2. Yes, and always allow in this conversation for commands that start with 'npm'",
      "  3. Yes, and always allow for commands that start with 'npm'",
      '  4. Yes, and use Auto mode until you exit',
      '  5. No, deny',
      '  6. No, and tell Antigravity what to do differently',
      '',
      '  ↑/↓ Navigate · enter Confirm',
      'esc to cancel                                                      sample-model · high',
    ].join('\n');
    const rc = readAgyMenu(runCmd)!;
    expect(rc).toMatchObject({ kind: 'permission', target: 'tool', title: 'Run this command?' });
    expect(rc.options.map((o) => [o.n, o.role, o.held])).toEqual([
      [1, 'allow_once', undefined],
      [2, 'allow_session', undefined],
      [3, 'allow_session', 'persists'],
      [4, undefined, 'mode'],
      [5, 'deny', undefined],
      [6, undefined, 'free_text'],
    ]);
    const rcCard = cardBody('m:k:rc', rc, 'herdr w1:p2', 'agy');
    expect(rcCard.allowedDecisions).toEqual(['allow_once', 'allow_session', 'deny']);
    expect(rcCard.allowAlways).toBe(true);
    expect(rcCard.heldOptions).toEqual([
      { label: "Yes, and always allow for commands that start with 'npm'", why: 'kept_beyond_session' },
      { label: 'Yes, and use Auto mode until you exit', why: 'permission_mode' },
      { label: 'No, and tell Antigravity what to do differently', why: 'free_text' },
    ]);

    // 5. Question (`ask_question`) prompt: Write-in held as free_text, deny uses Escape (`esc Skip`).
    const askQ = [
      'Question',
      rule,
      '',
      'Question 1/1: Pick a color',
      '',
      '> 1. Red',
      '  2. Blue',
      '  3. Write-in...',
      '',
      '  ↑/↓ Navigate · enter Select · esc Skip',
      'esc to cancel                                                      sample-model · high',
    ].join('\n');
    const aq = readAgyMenu(askQ)!;
    expect(aq).toMatchObject({ kind: 'question', denyKey: 'escape', header: 'Question', title: 'Question 1/1: Pick a color', cursor: 1 });
    expect(aq.options.map((o) => [o.label, o.held])).toEqual([
      ['Red', undefined],
      ['Blue', undefined],
      ['Write-in...', 'free_text'],
    ]);
    expect(optionOf(aq, { kind: 'answer', answers: { menu: 'Blue' } }, 'agy')).toBe(2);
    expect(optionOf(aq, { kind: 'deny' }, 'agy')).toBe('escape');
    expect(() => optionOf(aq, { kind: 'answer', answers: { menu: '3' } }, 'agy')).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));

    // 6. Feedback survey: NEVER a menu, NEVER a dialog, NEVER an unrecognised prompt.
    const feedback = [
      '  All checks passed.',
      '',
      " How's the CLI experience so far? Help us improve:",
      ' [1] Good  [2] Fine  [3] Bad  [0] Skip',
      '',
      '? for shortcuts                                            auto · sample-model · high',
    ].join('\n');
    expect(isFeedbackPrompt('agy', feedback)).toBe(true);
    expect(readAgyMenu(feedback)).toBeUndefined();
    expect(readAgyScreen(feedback)).toEqual({ kind: 'unknown' });
    expect(extractUnrecognizedPrompt('agy', feedback)).toBeUndefined();

    // 7. Idle box with ANSI 38;5;8 gray placeholder vs typed text vs working (`esc to cancel`) vs start notice (`esc to dismiss`).
    const agyAnsiPlaceholder = [
      '',
      `\x1b[0m\x1b[38;5;8m${rule}\x1b[0m`,
      '\x1b[0m\x1b[38;5;12m>\x1b[0m \x1b[0m\x1b[38;5;8mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m',
      `\x1b[0m\x1b[38;5;8m${rule}\x1b[0m`,
      '\x1b[0m\x1b[38;5;8m? for shortcuts                                          auto · sample-model · high\x1b[0m',
    ].join('\n');
    expect(readAgyScreen(agyAnsiPlaceholder)).toEqual({ kind: 'idle', box: '', suggestion: 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)' });

    const agyTyped = [
      '',
      `\x1b[0m\x1b[38;5;8m${rule}\x1b[0m`,
      '\x1b[0m\x1b[38;5;12m>\x1b[0m run unit tests',
      `\x1b[0m\x1b[38;5;8m${rule}\x1b[0m`,
      '                                                          auto · sample-model · high',
    ].join('\n');
    expect(readAgyScreen(agyTyped)).toEqual({ kind: 'idle', box: 'run unit tests' });

    const agyWorking = [
      '⣷  Running command...',
      rule,
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
      rule,
      'esc to cancel                                             auto · sample-model · high',
    ].join('\n');
    expect(readAgyScreen(agyWorking)).toEqual({ kind: 'working' });

    const agyStartNotice = [
      ' ┃ Auto is now the default agent mode',
      ' ┃ Press Shift+Tab to switch agent modes.',
      ' ┃ esc to dismiss',
      rule,
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
      rule,
      '? for shortcuts                                           auto · sample-model · high',
    ].join('\n');
    expect(readAgyScreen(agyStartNotice)).toEqual({ kind: 'dialog' });
    expect(readAgyMenu(agyStartNotice)).toBeUndefined();

    // 8. Markdown blockquote `> 1. ...` above idle box is NEVER a menu; multi-select checkboxes fall back to unrecognised prompt text.
    const mdQuote = ['> 1. First item', '  2. Second item', '', rule, '> ', rule, '? for shortcuts'].join('\n');
    expect(readAgyMenu(mdQuote)).toBeUndefined();
    const multiSelect = ['Question', rule, '', 'Question 1/1: Select features', '', '> 1. [ ] Alpha', '  2. [ ] Beta', '', '  ↑/↓ Navigate · space Toggle · enter Submit'].join('\n');
    expect(readAgyMenu(multiSelect)).toBeUndefined();
    expect(readAgyScreen(multiSelect).kind).toBe('dialog');
    expect(extractUnrecognizedPrompt('agy', multiSelect)).toContain('Question 1/1: Select features');
    expect(extractUnrecognizedPrompt('agy', multiSelect)).toContain('> 1. [ ] Alpha');
  });

  it('Claude Code folder-trust prompt is recognised by readTrustMenu (numbered and unnumbered), while permission menus are not #OV-5', () => {
    const claudeTrust = [
      'Accessing workspace:',
      '/work/sample-project',
      '',
      'Quick safety check: Is this a project you created or one you trust?',
      '',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
      '',
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    expect(readTrustMenu('claude-code', claudeTrust)).toMatchObject({ acceptOption: 1 });
    const unnumberedTrust = [
      'Do you trust the files in this folder?',
      '/work/sample-project',
      '',
      '❯ Yes, proceed',
      '  No, exit',
      '',
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    expect(readTrustMenu('claude-code', unnumberedTrust)).toMatchObject({ acceptOption: 1 });
    // Regular permission / plan menus are never folder-trust menus.
    expect(readTrustMenu('claude-code', menuScreen('bash'))).toBeUndefined();
    expect(readTrustMenu('claude-code', menuScreen('plan'))).toBeUndefined();
  });

  it('review regression guards: 256-color/RGB reset after 38;5;8, mode/persist options held on agy, prose esc-to-dismiss ignored, bordered extractUnrecognizedPrompt #OV-4 #OV-5', () => {
    const rule = '─'.repeat(70);
    // 256-color foreground switch from 38;5;8 to 38;5;15 (or truecolor 38;2;...) MUST NOT stay muted.
    const typed256 = ['● Ready', '', rule, '> \x1b[38;5;8m\x1b[38;5;15mhello world\x1b[0m', rule, '  ? for shortcuts'].join('\n');
    expect(readAgyScreen(typed256)).toEqual({ kind: 'idle', box: 'hello world' });
    const typedRgb = ['● Ready', '', rule, '> \x1b[38;5;8m\x1b[38;2;240;240;240mhello rgb\x1b[0m', rule, '  ? for shortcuts'].join('\n');
    expect(readAgyScreen(typedRgb)).toEqual({ kind: 'idle', box: 'hello rgb' });

    // Mode-switch and persistent options cannot slip into allow_once on agy.
    const modeAndPersist = [
      'Edit file',
      rule,
      '',
      'Accept this file edit?',
      '> 1. Yes, allow once',
      '  2. Yes, accept edits',
      "  3. Yes, allow and don't ask again",
      '  4. No, deny',
      '',
      '  ↑/↓ Navigate · enter Confirm',
    ].join('\n');
    const mp = readAgyMenu(modeAndPersist)!;
    expect(mp.kind).toBe('permission');
    expect(mp.options.map((o) => [o.n, o.role, o.held])).toEqual([
      [1, 'allow_once', undefined],
      [2, undefined, 'mode'],
      [3, undefined, 'persists'],
      [4, 'deny', undefined],
    ]);

    // Prose mentioning "esc to dismiss" is NOT a start notice dialog.
    const proseIdle = ['● Press esc to dismiss the modal when done.', '', rule, '> ', rule, '  ? for shortcuts'].join('\n');
    expect(readAgyScreen(proseIdle)).toEqual({ kind: 'idle', box: '' });
    // A bordered start notice line IS a dialog.
    const boxNotice = ['┃ Notice', '┃ esc to dismiss', '', rule, '> ', rule, '  ? for shortcuts'].join('\n');
    expect(readAgyScreen(boxNotice)).toEqual({ kind: 'dialog' });

    // Bordered unrecognised prompt extracts the body inside the box, not just the footer after `╰───╯`.
    const bordered = ['╭──────────────────────────────╮', '│ Sign in required             │', '│ Open the browser to continue │', '╰──────────────────────────────╯', 'Press any key'].join('\n');
    const extracted = extractUnrecognizedPrompt('agy', bordered)!;
    expect(extracted).toContain('Sign in required');
    expect(extracted).toContain('Open the browser to continue');
  });
});
