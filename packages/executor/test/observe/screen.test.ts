import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { classifyRequestRisk } from '@agents-io/protocol';
import {
  agyModelCompletion,
  boxHolds,
  claudeDraftCheck,
  extractUnrecognizedPrompt,
  isCollapsed,
  isFeedbackPrompt,
  promptQuestion,
  readAgyMenu,
  readAgyScreen,
  readClaudeMenu,
  readClaudeScreen,
  readCodexMenu,
  readCodexScreen,
  readMenu,
  readTrustMenu,
  typeableBox,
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
    expect(m).toMatchObject({ kind: 'permission', target: 'command', header: 'Bash command', preview: 'ls -la src\nList the source files', title: 'Do you want to proceed?', cursor: 1 });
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
      { n: 4, label: 'Chat about this' },
    ]);
    // A plan's approval: a question; its mode-changing choice is left to the terminal.
    const plan = readClaudeMenu(menuScreen('plan'))!;
    expect(plan).toMatchObject({ kind: 'question', header: 'Ready to code?', title: 'Would you like to proceed?' });
    expect(plan.options.map((o) => o.held)).toEqual(['mode', undefined, undefined]);
    expect(readClaudeMenu(menuScreen('yes-no'))!.options.map((o) => o.role)).toEqual(['allow_once', 'deny']);
  });

  it('a question that wraps is its whole paragraph, not its first line with the rest as a preview; a table above stays out of it #OV-5', () => {
    const rule = '─'.repeat(100);
    const screen = [
      '⏺ Two things are left:',
      '',
      '  | what           | to check first      |',
      '  |----------------|---------------------|',
      '  | settings text  | the zh-Hans wording |',
      '',
      rule,
      ' ☐ Next step',
      '',
      'Which should I do next? The table above says what each one needs',
      'to check first.',
      '',
      '❯ 1. Fix the settings text',
      '     Smaller',
      '  2. Change the Keep rule',
      '  3. Type something.',
      rule,
      '  4. Chat about this',
      '',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
      '',
    ].join('\n');
    const q = readClaudeMenu(screen)!;
    expect(q).toMatchObject({ kind: 'question', header: '☐ Next step', title: 'Which should I do next? The table above says what each one needs to check first.' });
    expect(q.preview ?? '').not.toContain('to check first');
    // A question on one line keeps the lines under it as they were.
    const one = readClaudeMenu(screen.replace('Which should I do next? The table above says what each one needs\nto check first.', 'Which should I do next?\nThe table says why.'))!;
    expect(one.title).toBe('Which should I do next?');
  });

  it('offers only Claude’s separated chat action and invalidates it when the separator vanishes', () => {
    const screen = menuScreen('question');
    const menu = readClaudeMenu(screen)!;
    expect(optionOf(menu, { kind: 'answer', answers: { menu: 'Chat about this' } })).toBe(4);
    const joined = readClaudeMenu(screen.replace(/─+\n   4\./, '   4.'))!;
    expect(joined.fp).not.toBe(menu.fp);
    expect(joined.options.at(-1)?.held).toBe('free_text');
    const similar = readClaudeMenu(screen.replace('Chat about this', 'Chat about this instead'))!;
    expect(similar.options.at(-1)?.held).toBe('free_text');
    const approval = readClaudeMenu(screen.replace('Red', 'Yes').replace('Blue', 'No'))!;
    expect(approval.kind).toBe('permission');
    expect(approval.claudeWriteIn).toBeUndefined();
    expect(joined.claudeWriteIn).toBeUndefined();
    expect(similar.claudeWriteIn).toBeUndefined();
    expect(readClaudeMenu(screen.replace('☐ Color', '☐ Color ☐ Size'))?.claudeWriteIn).toBeUndefined();
    expect(readClaudeMenu(screen.replace('Enter to select', 'Space to toggle'))?.claudeWriteIn).toBeUndefined();
    expect(readClaudeMenu(screen.replace('Type something.', 'manual draft'))).toBeUndefined();
    expect(approval.options.at(-1)?.held).toBe('free_text');
    expect(() => optionOf(approval, { kind: 'answer', answers: { menu: '4' } })).toThrow();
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
      risk: { writes: true, elevated: true },
      allowedDecisions: ['allow_once', 'deny'],
      allowAlways: false,
      defaultDeny: true,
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
    expect(qc.questions![0]!.options!.map((o) => o.label)).toEqual(['Red', 'Blue', 'Chat about this']);
    expect(qc.heldOptions).toBeUndefined();
    expect(qc.questions![0]!.id).toBe('claudeSingleSelect');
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
      expect(m).toMatchObject({ kind: 'permission', target: 'command', header: 'Bash command', title: 'Do you want to proceed?', cursor: 1 });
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

  it('confirms only the highlighted agy /model completion for the exact pasted command, while keeping navigation closed to other input', () => {
    const rule = '─'.repeat(68);
    const command = '/model gemini-4-carbon';
    const on = '> Gemini 4 Carbon (Medium)   gemini-4-carbon-medium';
    const footer = '↑/↓ Navigate · enter Select · tab Complete';
    const screen = [rule, '> ' + command, rule, on, '  Gemini 4 Carbon (High)   gemini-4-carbon-high', '', footer, 'esc to cancel  auto · Gemini 4 Neon · high'].join('\n');
    expect(readAgyScreen(screen)).toEqual({ kind: 'dialog', nav: true });
    expect(agyModelCompletion(screen, command)).toBe(true);
    const fixed = '/model gemini-pro-orchestrator';
    expect(agyModelCompletion(screen.replace(command, fixed).replace(on, '> Orchestrator (Carbon)  gemini-pro-orchestrator'), fixed)).toBe(true);
    for (const bad of [
      screen.replace(on, '> Gemini 4 Carbon (High)   gemini-4-carbon-medium'),
      screen.replace(on, '> Gemini 4 Carbon (Low)   gemini-4-carbon-low-extra'),
      screen.replace(on, '> Gemini 4 Neon (High)   gemini-4-neon-high'),
      screen.replace(on, '> Gemini 4 Carbon (High)   gemini-4-car...'),
      screen.replace('  Gemini', '> Gemini'),
      screen.replace(command, command + ' draft'),
      screen.replace(footer, '↑/↓ Navigate · enter Confirm'), screen.replace(footer, 'Run this command?\n' + footer),
    ]) expect(agyModelCompletion(bad, command)).toBe(false);
    expect(agyModelCompletion(screen, '/model gemini-4')).toBe(false);
    expect(agyModelCompletion(screen, '/effort high')).toBe(false);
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
    expect(rc).toMatchObject({ kind: 'permission', target: 'command', title: 'Run this command?' });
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
    const noticeMenu = readAgyMenu(agyStartNotice)!;
    expect(noticeMenu).toMatchObject({ kind: 'question', denyKey: 'escape', title: 'Auto is now the default agent mode', options: [], cursor: 0 });
    expect(cardBody('m:ag-notice', noticeMenu, 'herdr w1:p2', 'agy')).toMatchObject({ kind: 'question', allowedDecisions: ['deny'], defaultDeny: false });
    expect(optionOf(noticeMenu, { kind: 'deny' }, 'agy')).toBe('escape');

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

  it('recognises a wrapped role notice taller than the Codex footer search window #OV-4', () => {
    const rows = ['[agents-io wake: 1 item]', 'role: lead', ...Array.from({ length: 12 }, (_, index) => `child ${index}`)];
    const screen = [`› ${rows.join('\n  ')}`, '─'.repeat(80), '  sample-model medium · ~/work', '  ⚠ 1 warning · f2 to view'];
    const verdict = readCodexScreen(screen.join('\n'));
    expect(verdict).toEqual({ kind: 'idle', box: rows.join('\n') });
    expect(verdict.kind === 'idle' && boxHolds(verdict.box, rows.join(' '))).toBe(true);
    expect(readCodexScreen(screen.slice(1).join('\n')).kind).not.toBe('idle');
    expect(readCodexScreen([...screen, '  Press enter to confirm'].join('\n')).kind).not.toBe('idle');
  });

  it('distinguishes the completed Codex queue tip from live working cues #OV-4', () => {
    const tip = '  └ Tip: Press tab to queue a message while Codex is working. It will be sent when Codex finishes its turn.';
    const rule = '─'.repeat(110);
    const composer = ['› Ask Codex to do anything', rule, '  sample-model · ~/work/app', '  ? for shortcuts'];
    const history = [tip, '', '  Worked for 4s • 1:39 AM', rule];
    const idle = { kind: 'idle', box: '', suggestion: 'Ask Codex to do anything' };
    expect(readCodexScreen([...history, ...composer].join('\n'))).toEqual(idle);
    const narrowRule = '─'.repeat(28);
    const narrow = [
      '  └ \x1b[1mTip:\x1b[0m Press',
      '    \x1b[2mtab to queue a message\x1b[0m',
      '    while Codex is working.',
      '    It will be sent when',
      '    Codex finishes its turn.',
      '', '  Worked for 4s • 1:39 AM', narrowRule,
      '› \x1b[2mAsk Codex to do anything\x1b[0m', narrowRule,
      '  sample-model · ~/work/app', '  ? for shortcuts',
    ];
    expect(readCodexScreen(narrow.join('\n'))).toEqual(idle);
    const wrapped = tip.match(/.{1,32}/gu)!;
    const shortRule = '─'.repeat(32);
    expect(readCodexScreen([...wrapped, '', history[2], shortRule, composer[0], shortRule, ...composer.slice(2)].join('\n'))).toEqual(idle);
    for (const footer of ['  tab to queue message', '  esc to interrupt']) {
      expect(readCodexScreen([...history, ...composer.slice(0, -1), footer].join('\n'))).toEqual({ kind: 'working' });
    }
    expect(readCodexScreen([...history, '› unfinished draft', ...composer.slice(1)].join('\n'))).toEqual({ kind: 'idle', box: 'unfinished draft' });
    expect(readCodexScreen([...history, ...composer, '  ⇧← pending question'].join('\n'))).toEqual({ kind: 'dialog' });
    const notice = [...history, '  Workspace notice', '  Press Enter to continue…'];
    expect(readCodexMenu(notice.join('\n'))).toMatchObject({ kind: 'question', title: 'Press Enter to continue…' });
    expect(readCodexMenu([...notice, '  tab to queue message'].join('\n'))).toBeUndefined();
  });

  it('Codex screens, overlays, collapsed paste, and menus: idle box, working, command/edit/permission approvals, request_user_input, trust, update, and unrecognised dialogs #OV-4 #OV-5 #OV-10', () => {
    // 1. Idle input box with ANSI SGR 2 dim placeholder and passive update banner above it.
    const codexIdleAnsi = [
      '╭──────────────────────────────────────────────────────╮',
      '│ ✨ Update available! 0.1.0 -> 0.2.0                  │',
      '│ Run update command to upgrade.                       │',
      '╰──────────────────────────────────────────────────────╯',
      '  >_ OpenAI Codex (v0.1.0)',
      '     ~/work/sample-app',
      '\x1b[0m\x1b[1m\x1b[48;2;65;69;76m›\x1b[0m\x1b[48;2;65;69;76m \x1b[0m\x1b[2m\x1b[48;2;65;69;76mAsk Codex to do anything\x1b[0m\x1b[48;2;65;69;76m   \x1b[0m',
      '  sample-model medium · ~/work/sample-app',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    expect(readCodexScreen(codexIdleAnsi)).toEqual({ kind: 'idle', box: '', suggestion: 'Ask Codex to do anything' });

    // Typed text (where `? for shortcuts` disappears from the bottom line) and multiline shaded paste.
    const codexTyped = [
      '\x1b[0m\x1b[1m\x1b[48;2;65;69;76m›\x1b[0m\x1b[48;2;65;69;76m line one\x1b[0m',
      '\x1b[0m\x1b[48;2;65;69;76m  line two\x1b[0m',
      '  sample-model medium · ~/work/sample-app',
    ].join('\n');
    expect(readCodexScreen(codexTyped)).toEqual({ kind: 'idle', box: 'line one\nline two' });

    // Collapsed paste `[Pasted Content N chars]` (ASCII and Unicode codepoints).
    const codexPasted = [
      '\x1b[0m\x1b[1m\x1b[48;2;65;69;76m›\x1b[0m\x1b[48;2;65;69;76m \x1b[0m\x1b[38;5;6m\x1b[48;2;65;69;76m[Pasted Content 1200 chars]\x1b[0m',
      '  sample-model medium · ~/work/sample-app',
    ].join('\n');
    expect(readCodexScreen(codexPasted)).toEqual({ kind: 'idle', box: '[Pasted Content 1200 chars]' });
    expect(isCollapsed('[Pasted Content 1200 chars]')).toBe(true);
    expect(boxHolds('[Pasted Content 1200 chars]', 'a'.repeat(1200))).toBe(true);
    expect(boxHolds('[Pasted Content 1200 chars]', 'a'.repeat(1199))).toBe(false);
    expect(boxHolds('[Pasted Content 3 chars]', 'a😀b')).toBe(true);

    // 2. Working screen: spinner with `esc to interrupt` above visible `› ` input box.
    const codexWorking = [
      '› Run the unit tests',
      '• Working (3s • esc to interrupt)',
      '› Ask Codex to do anything',
      '  sample-model medium · ~/work/sample-app',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    expect(readCodexScreen(codexWorking)).toEqual({ kind: 'working' });

    // 3. Overlays refused as `dialog` (never empty idle box): Ctrl+T pager, `/model`, `/resume` (Codex's own navigation: `nav`), `⇧←` async pane (a question).
    const transcriptOverlay = ['  T R A N S C R I P T', '  Turn 1 output...', '', '  ↑/↓ to scroll · esc to close'].join('\n');
    expect(readCodexScreen(transcriptOverlay)).toEqual({ kind: 'dialog', nav: true });
    const modelPicker = ['  Select Model and Effort', '› 1. model-alpha (current)', '  2. model-beta', '  enter select · esc back'].join('\n');
    expect(readCodexScreen(modelPicker)).toEqual({ kind: 'dialog', nav: true });
    const resumeOverlay = ['  Resume a previous session', '  Search sessions...', '  enter select · esc back'].join('\n');
    expect(readCodexScreen(resumeOverlay)).toEqual({ kind: 'dialog', nav: true });
    const asyncPane = ['› Ask Codex to do anything', '  sample-model medium · ~/work/sample-app · ⇧← pending question'].join('\n');
    expect(readCodexScreen(asyncPane)).toEqual({ kind: 'dialog' });

    // 4. Shell command approval menu.
    const cmdApproval = [
      '• Running npm test',
      '  Would you like to run the following command?',
      '  Environment: local',
      '  Reason: Run project test suite',
      '  $ npm test',
      '› 1. Yes, proceed (y)',
      "  2. Yes, and don't ask again for commands that start with `npm test` (p)",
      '  3. No, and tell Codex what to do differently (esc)',
      '  Press enter to confirm or esc to cancel',
    ].join('\n');
    const cmdMenu = readCodexMenu(cmdApproval)!;
    expect(cmdMenu).toMatchObject({ kind: 'permission', target: 'command', denyKey: 'escape', title: 'Would you like to run the following command?', cursor: 1 });
    expect(cmdMenu.preview).toContain('$ npm test');
    expect(cmdMenu.options.map((o) => [o.n, o.role, o.held])).toEqual([
      [1, 'allow_once', undefined],
      [2, 'allow_session', 'persists'],
      [3, 'deny', undefined],
    ]);
    const cmdCard = cardBody('m:cx1', cmdMenu, 'herdr w1:p1', 'codex');
    expect(cmdCard).toMatchObject({ kind: 'tool_approval', title: 'Codex asks in herdr w1:p1: Would you like to run the following command?', allowedDecisions: ['allow_once', 'deny'], allowAlways: false });
    expect(cmdCard.heldOptions).toEqual([{ label: "Yes, and don't ask again for commands that start with `npm test` (p)", why: 'kept_beyond_session' }]);
    expect(optionOf(cmdMenu, { kind: 'allow_once' }, 'codex')).toBe(1);
    expect(optionOf(cmdMenu, { kind: 'deny' }, 'codex')).toBe('escape');
    expect(() => optionOf(cmdMenu, { kind: 'allow_session' }, 'codex')).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));
    expect(readTrustMenu('codex', cmdApproval)).toBeUndefined();

    // 5. File edit approval: session-scoped option is offered; persistent "for these files" option is held.
    const editSession = [
      '• Added src/app.ts (+2 -0)',
      '  Would you like to make the following edits?',
      '  Destination: /work/sample-app/src/app.ts',
      '› 1. Yes, proceed (y)',
      '  2. Yes, allow for this session (a)',
      '  3. No, and tell Codex what to do differently (esc)',
      '  Press enter to confirm or esc to cancel',
    ].join('\n');
    const editSessionMenu = readCodexMenu(editSession)!;
    expect(editSessionMenu).toMatchObject({ kind: 'permission', target: 'file', denyKey: 'escape' });
    expect(cardBody('m:cx2', editSessionMenu, 'herdr w1:p1', 'codex')).toMatchObject({
      kind: 'file_change',
      risk: { writes: true },
      allowedDecisions: ['allow_once', 'allow_session', 'deny'],
      allowAlways: true,
    });

    const editPersist = [
      '  Would you like to make the following edits?',
      '  Destination: /work/sample-app/src/app.ts',
      '› 1. Yes, proceed (y)',
      "  2. Yes, and don't ask again for these files (a)",
      '  3. No, and tell Codex what to do differently (esc)',
      '  Press enter to confirm or esc to cancel',
    ].join('\n');
    const editPersistMenu = readCodexMenu(editPersist)!;
    expect(editPersistMenu.options[1]).toMatchObject({ role: 'allow_session', held: 'persists' });
    expect(cardBody('m:cx3', editPersistMenu, 'herdr w1:p1', 'codex').allowedDecisions).toEqual(['allow_once', 'deny']);

    // 6. Permission grant approval.
    const permGrant = [
      '  Would you like to grant these permissions?',
      '  Network access: example.org',
      '› 1. Yes, proceed (y)',
      '  2. No, and tell Codex what to do differently (esc)',
      '  Press enter to confirm or esc to cancel',
    ].join('\n');
    const permMenu = readCodexMenu(permGrant)!;
    expect(permMenu).toMatchObject({ kind: 'permission', target: 'tool', elevated: true, network: true, denyKey: 'escape' });
    expect(cardBody('m:cx4', permMenu, 'herdr w1:p1', 'codex')).toMatchObject({ kind: 'tool_approval', risk: { network: true, elevated: true }, allowedDecisions: ['allow_once', 'deny'], defaultDeny: true });

    // 7. request_user_input (`Question N/M` + `None of the above` held as free_text).
    const rui = [
      '  Question 1/2',
      '  Which storage engine should be used?',
      '› 1. SQLite',
      '  2. Memory',
      '  3. None of the above',
      '  enter select · esc skip',
    ].join('\n');
    const ruiMenu = readCodexMenu(rui)!;
    expect(ruiMenu).toMatchObject({ kind: 'question', header: 'Question 1/2', title: 'Which storage engine should be used?', denyKey: 'escape' });
    expect(ruiMenu.options.map((o) => [o.label, o.held])).toEqual([
      ['SQLite', undefined],
      ['Memory', undefined],
      ['None of the above', 'free_text'],
    ]);
    expect(optionOf(ruiMenu, { kind: 'answer', answers: { menu: 'Memory' } }, 'codex')).toBe(2);
    expect(optionOf(ruiMenu, { kind: 'deny' }, 'codex')).toBe('escape');
    expect(() => optionOf(ruiMenu, { kind: 'answer', answers: { menu: '3' } }, 'codex')).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));

    // 8. Folder trust (both classic and Folder access variants) -> recognised by readTrustMenu, deny uses explicit option.
    const trustClassic = ['  Do you trust the contents of this directory?', '  /work/sample-app', '', '› 1. Yes, continue', '  2. No, quit'].join('\n');
    expect(readTrustMenu('codex', trustClassic)).toMatchObject({ acceptOption: 1 });
    expect(optionOf(readCodexMenu(trustClassic)!, { kind: 'deny' }, 'codex')).toBe(2);

    const trustModern = [
      '  Folder access',
      '  /work/sample-app',
      '',
      '  Trust this folder? Codex can read, edit, and run files here.',
      '',
      '› 1. Trust and continue',
      '  2. Back to Agent Command Center',
      '',
      '  enter continue · esc back',
    ].join('\n');
    const tm = readCodexMenu(trustModern)!;
    expect(tm).toMatchObject({ kind: 'question', trust: true, denyKey: 'option', header: 'Folder access', title: 'Trust this folder?' });
    expect(readTrustMenu('codex', trustModern)).toMatchObject({ acceptOption: 1 });
    expect(optionOf(tm, { kind: 'deny' }, 'codex')).toBe(2);
    // A direct launch with no overview to return to offers Quit instead.
    const direct = trustModern.replace('Back to Agent Command Center', 'Quit').replace('esc back', 'esc quit');
    expect(readTrustMenu('codex', direct)).toMatchObject({ acceptOption: 1 });

    // 9. Update prompt: surfaced as a question card, NEVER treated as folder trust.
    const updatePrompt = [
      '  Update available · 0.1.0 → 0.2.0',
      '  Release notes: https://example.org/releases',
      '',
      '› 1. Update now',
      '  2. Skip',
      '  3. Skip until next version',
      '',
      '  enter continue · esc skip',
    ].join('\n');
    const updMenu = readCodexMenu(updatePrompt)!;
    expect(updMenu).toMatchObject({ kind: 'question', denyKey: 'escape', title: 'Update available · 0.1.0 → 0.2.0' });
    expect(updMenu.trust).toBeUndefined();
    expect(readTrustMenu('codex', updatePrompt)).toBeUndefined();

    // 10. Unrecognised Codex dialog (e.g. checkboxes) -> not a menu, screen is `dialog`, prompt lines extracted after bullet.
    const unrec = ['• Previous step complete', '  Select tools to enable:', '  • Check permissions', '› 1. [ ] Search', '  2. [ ] Browser', '  space to toggle · enter confirm'].join('\n');
    expect(readCodexMenu(unrec)).toBeUndefined();
    expect(readCodexScreen(unrec)).toEqual({ kind: 'dialog' });
    const lines = extractUnrecognizedPrompt('codex', unrec)!;
    expect(lines).toContain('Select tools to enable:');
    expect(lines).toContain('• Check permissions');
    expect(lines).not.toContain('Previous step complete');

    // 11. Adversarial review regression guards:
    // - Local pickers (`/model`, `/resume`) are `dialog` for OV-4, NEVER `readCodexMenu` cards for OV-5.
    expect(readCodexMenu(modelPicker)).toBeUndefined();
    expect(readCodexMenu(resumeOverlay)).toBeUndefined();
    // - Scrollback `› 1.` numbered list without a dialog footer or prompt cue is NEVER a menu.
    const scrollbackList = ['  Summary of steps:', '› 1. First step', '  2. Second step'].join('\n');
    expect(readCodexMenu(scrollbackList)).toBeUndefined();
    // - Persistent, mode-changing, always-deny, and free-text options NEVER slip into allow_once or unheld options.
    const trickyPerms = [
      '  Would you like to run the following command?',
      '  $ npm test',
      '› 1. Yes, proceed (y)',
      '  2. Yes, allow permanently (p)',
      '  3. Yes, proceed and switch to full access',
      '  4. No, and always deny',
      '  5. No, and tell Codex what to do differently (esc)',
      '  Press enter to confirm or esc to cancel',
    ].join('\n');
    const tp = readCodexMenu(trickyPerms)!;
    expect(tp.kind).toBe('permission');
    expect(tp.options.map((o) => [o.n, o.role, o.held])).toEqual([
      [1, 'allow_once', undefined],
      [2, undefined, 'persists'],
      [3, undefined, 'mode'],
      [4, undefined, 'persists'],
      [5, 'deny', undefined],
    ]);
    // - `tab to queue` indicates a working turn even if `esc to interrupt` scrolled >6 lines above composer.
    const tabQueue = [
      '• Working (10s • esc to interrupt)',
      ...Array.from({ length: 8 }, (_, i) => `  step ${i + 1}`),
      '› Ask Codex to do anything',
      '  sample-model · ~/work/app',
      '  tab to queue message',
    ].join('\n');
    expect(readCodexScreen(tabQueue)).toEqual({ kind: 'working' });
    // - Unshaded dim popup rows below a shaded empty composer are rejected (never empty idle box).
    const dimPopup = [
      '\x1b[0m\x1b[1m\x1b[48;2;65;69;76m›\x1b[0m\x1b[48;2;65;69;76m \x1b[0m\x1b[2m\x1b[48;2;65;69;76mAsk Codex to do anything\x1b[0m',
      '\x1b[2m  /model   Switch model\x1b[0m',
      '\x1b[2m  /resume  Resume session\x1b[0m',
      '  sample-model · ~/work/app',
    ].join('\n');
    expect(readCodexScreen(dimPopup).kind).not.toBe('idle');
  });

  it('Codex 0.174.0 fixes: rule-bordered idle & update box, request_user_input esc-to-interrupt footer, elevated shell, patch header/cwd, and CHECKBOX ordering #OV-4 #OV-5 #RQ-6', () => {
    const rule = '─'.repeat(80);
    // 1. Unshaded rule-bordered composer (plain + ANSI) and passive update banner above it -> idle, never unknown.
    const codexRuleIdle = [
      '╭───────────────────────────────────────────────╮',
      '│ Update available! 0.174.0 -> 99.0.0           │',
      '╰───────────────────────────────────────────────╯',
      '  >_ Codex (v0.174.0)',
      '     /workspace/app',
      `\x1b[38;2;128;128;128m${rule}`,
      '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m',
      `\x1b[38;2;128;128;128m${rule}\x1b[39m`,
      '  stub-model default · /workspace/app',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    expect(readCodexScreen(codexRuleIdle)).toEqual({ kind: 'idle', box: '', suggestion: 'Ask Codex to do anything' });
    expect(readMenu('codex', codexRuleIdle)).toBeUndefined();
    // Non-rule unindented overlay between closing rule and status line is still rejected.
    const ruleOverlay = [rule, '› Ask Codex to do anything', rule, 'Popup overlay line', '  stub-model default · /workspace/app'].join('\n');
    expect(readCodexScreen(ruleOverlay).kind).not.toBe('idle');

    // 2. Codex question with `tab to add notes | enter to submit answer | esc to interrupt` footer -> dialog + question card.
    const codexQ = [
      '  Question 1/1 (1 unanswered)',
      '  Which color?',
      '  › 1. Red                warm',
      '    2. Blue               calm',
      '    3. None of the above  Optionally, add details in notes (tab)',
      '  tab to add notes | enter to submit answer | esc to interrupt',
    ].join('\n');
    expect(readCodexScreen(codexQ)).toEqual({ kind: 'dialog' });
    const qm = readMenu('codex', codexQ)!;
    expect(qm).toMatchObject({ kind: 'question', header: 'Question 1/1 (1 unanswered)', title: 'Which color?', cursor: 1 });
    expect(qm.options[2]).toMatchObject({ label: 'None of the above  Optionally, add details in notes (tab)', held: 'free_text' });

    // 3. Codex shell approval with `outside the sandbox` -> elevated + writes -> high risk.
    const codexShell = [
      '    ▸ Running touch /workspace/other/out.txt',
      '  Would you like to run the following command?',
      '  Environment: local',
      '  Reason: Do you want to run this command outside the sandbox?',
      '  $ touch /workspace/other/out.txt',
      '› 1. Yes, proceed (y)',
      "  2. Yes, and don't ask again for commands that start with `touch /workspace/other/out.txt`",
      '     (p)',
      '  3. No, and tell Codex what to do differently (esc)',
      '  Press enter to confirm or esc to cancel',
    ].join('\n');
    const sm = readMenu('codex', codexShell, { cwd: '/workspace/app' })!;
    expect(sm).toMatchObject({ kind: 'permission', target: 'command', elevated: true });
    const sCard = cardBody('m:cs1', sm, 'herdr w1:p1', 'codex');
    expect(sCard).toMatchObject({ kind: 'tool_approval', risk: { writes: true, elevated: true }, defaultDeny: true });
    expect(classifyRequestRisk(sCard)).toBe('high');

    // 4. Codex patch approval: skips `1 +hi` & `+ Show details` when selecting header, preserves them in preview, detects cwd boundary.
    const codexPatch = [
      '• Added /workspace/other/outside.txt (+1 -0)',
      '    1 +hi',
      '    + Show details',
      '  Would you like to make the following edits?',
      '  Description: Apply proposed file edits',
      '  Destination: /workspace/other/outside.txt',
      '› 1. Yes, proceed (y)',
      "  2. Yes, and don't ask again for these files (a)",
      '  3. No, and tell Codex what to do differently (esc)',
      '  Press enter to confirm or esc to cancel',
    ].join('\n');
    const pmOut = readMenu('codex', codexPatch, { cwd: '/workspace/app' })!;
    expect(pmOut.header).toBeUndefined();
    expect(pmOut.preview).toContain('1 +hi');
    expect(pmOut.preview).toContain('+ Show details');
    expect(pmOut.preview).toContain('Destination: /workspace/other/outside.txt');
    expect(pmOut).toMatchObject({ kind: 'permission', target: 'file', elevated: true });
    expect(classifyRequestRisk(cardBody('m:cp1', pmOut, 'w', 'codex'))).toBe('high');
    const pmIn = readMenu('codex', codexPatch.replaceAll('/workspace/other/outside.txt', '/workspace/app/src/a.ts'), { cwd: '/workspace/app' })!;
    expect(pmIn.elevated).toBeUndefined();
    expect(classifyRequestRisk(cardBody('m:cp2', pmIn, 'w', 'codex'))).toBe('medium');

    // 5. Markdown `☐` checklist in idle or working Codex output never triggers false `dialog`.
    const codexChecklistIdle = ['• Todo list:', '☐ Write tests', '☐ Run build', rule, '› Ask Codex to do anything', rule, '  stub-model · /workspace/app', '  ← for agents · ? for shortcuts'].join('\n');
    expect(readCodexScreen(codexChecklistIdle)).toEqual({ kind: 'idle', box: '', suggestion: 'Ask Codex to do anything' });
    const codexChecklistWorking = ['• Todo list:', '☐ Write tests', '• Working (2s • esc to interrupt)', '› Ask Codex to do anything', '  stub-model · /workspace/app'].join('\n');
    expect(readCodexScreen(codexChecklistWorking)).toEqual({ kind: 'working' });
  });

  it('Claude 2.1.322 & agy fixes: question RULE, bash/read/create outside cwd, plan exit, bypass warning, api key, login, theme, security notes, and AGY_PLACEHOLDER #OV-5 #OV-10 #RQ-6', () => {
    const rule = '─'.repeat(80);
    const fence = '╌'.repeat(80);

    // 1. AGY Accept-edits mode placeholder.
    const agyAcceptEdits = [rule, '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)', rule, '? for shortcuts'].join('\n');
    expect(readAgyScreen(agyAcceptEdits)).toEqual({ kind: 'idle', box: '', suggestion: 'Accept-edits mode: file edits auto-approved (shift+tab to cycle)' });

    // 2. Claude question with horizontal RULE before `4. Chat about this`.
    const claudeQ = [rule, ' ☐ Color', '', 'Which color?', '', '❯ 1. Red', '     warm', '  2. Blue', '     calm', '  3. Type something.', rule, '  4. Chat about this', '', 'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n');
    const cq = readMenu('claude-code', claudeQ)!;
    expect(cq).toMatchObject({ kind: 'question', header: '☐ Color', title: 'Which color?' });
    expect(cq.options.map((o) => [o.n, o.label, o.held])).toEqual([
      [1, 'Red', undefined],
      [2, 'Blue', undefined],
      [3, 'Type something.', 'free_text'],
      [4, 'Chat about this', undefined],
    ]);

    // 3. Claude bash command -> permission, command, high risk.
    const claudeBash = [rule, ' Bash command', ' List a file outside the project', fence, ' ls -la /workspace/other', fence, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, allow reading from /workspace/other from this project', '   3. Yes, and switch to auto mode · auto mode handles these prompts for you', '   4. No', ' Esc to cancel · Tab to amend'].join('\n');
    const cb = readMenu('claude-code', claudeBash, { cwd: '/workspace/app' })!;
    expect(cb).toMatchObject({ kind: 'permission', target: 'command', elevated: true });
    expect(cb.options.map((o) => [o.role, o.held])).toEqual([
      ['allow_once', undefined],
      ['allow_session', 'persists'],
      [undefined, 'mode'],
      ['deny', undefined],
    ]);
    expect(classifyRequestRisk(cardBody('m:cb', cb, 'w'))).toBe('high');

    // 4. Claude read outside -> permission, tool_approval, elevated, allow_session offered -> high risk.
    const claudeRead = [rule, ' Read file', fence, ' Read(/workspace/other/secret.txt)', fence, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, allow reading from /workspace/other during this session', '   3. No', ' Esc to cancel · Tab to amend'].join('\n');
    const cr = readMenu('claude-code', claudeRead, { cwd: '/workspace/app' })!;
    expect(cr).toMatchObject({ kind: 'permission', target: 'tool', elevated: true });
    expect(cr.options.map((o) => [o.role, o.held])).toEqual([
      ['allow_once', undefined],
      ['allow_session', undefined],
      ['deny', undefined],
    ]);
    const crCard = cardBody('m:cr', cr, 'w');
    expect(crCard).toMatchObject({ kind: 'tool_approval', risk: { elevated: true }, allowedDecisions: ['allow_once', 'allow_session', 'deny'], defaultDeny: true });
    expect(classifyRequestRisk(crCard)).toBe('high');

    // 5. Claude create file inside vs outside cwd.
    const claudeCreateIn = [rule, ' Create file', ' ../app/new.txt', fence, '  1 hello', fence, ' Do you want to create new.txt?', ' ❯ 1. Yes', '   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)', '   3. No', ' Esc to cancel · Tab to amend'].join('\n');
    const cci = readMenu('claude-code', claudeCreateIn, { cwd: '/workspace/app' })!;
    expect(cci).toMatchObject({ kind: 'permission', target: 'file' });
    expect(cci.elevated).toBeUndefined();
    expect(classifyRequestRisk(cardBody('m:cci', cci, 'w'))).toBe('medium');

    const claudeCreateOut = claudeCreateIn.replace('../app/new.txt', '../other/outside.txt');
    const cco = readMenu('claude-code', claudeCreateOut, { cwd: '/workspace/app' })!;
    expect(cco).toMatchObject({ kind: 'permission', target: 'file', elevated: true });
    expect(classifyRequestRisk(cardBody('m:cco', cco, 'w'))).toBe('high');

    // 6. Claude plan exit: narrow OV-5 exception ONLY on `Exit plan mode?` + safe default/manual approve, defaultDeny: true -> high risk.
    const claudePlanExit = [rule, ' Exit plan mode?', '', '  Claude wants to exit plan mode', '', '  ❯ 1. Yes, and switch to default (ask each time) for this session', '    2. Yes, and auto-accept edits', '    3. No'].join('\n');
    const cp = readMenu('claude-code', claudePlanExit)!;
    expect(cp).toMatchObject({ kind: 'permission', target: 'tool', title: 'Exit plan mode?' });
    expect(cp.options.map((o) => [o.role, o.held])).toEqual([
      ['allow_once', undefined],
      [undefined, 'mode'],
      ['deny', undefined],
    ]);
    const cpCard = cardBody('m:cp', cp, 'w');
    expect(cpCard).toMatchObject({ kind: 'tool_approval', defaultDeny: true, allowedDecisions: ['allow_once', 'deny'] });
    expect(classifyRequestRisk(cpCard)).toBe('high');

    // 7. Bypass warning & custom API key approval -> elevated high-risk question with clean title.
    const bypass = [rule, '  WARNING: Claude Code running in Bypass Permissions mode', '', '  In Bypass Permissions mode, Claude Code will not ask for approval.', '  https://code.claude.com/docs/en/security', '', '  ❯ No, exit', '    Yes, I accept', '', '  Enter to confirm · Esc to cancel'].join('\n');
    const bm = readMenu('claude-code', bypass)!;
    expect(bm).toMatchObject({ kind: 'question', promptClass: 'bypass_warning', elevated: true, title: 'WARNING: Claude Code running in Bypass Permissions mode' });
    expect(classifyRequestRisk(cardBody('m:bm', bm, 'w'))).toBe('high');

    const apiKey = ['Welcome', '..........................................................', '     █████▓▓░', '.......█ █   █ █..........................................', rule, '  Detected a custom API key in your environment', '  ANTHROPIC_API_KEY: sk-ant-...0000', '  Do you want to use this API key?', '    Yes', '  ❯ No (recommended)', '  Enter to confirm · Esc to cancel'].join('\n');
    const ak = readMenu('claude-code', apiKey)!;
    expect(ak).toMatchObject({ kind: 'question', promptClass: 'api_key', elevated: true, header: 'Detected a custom API key in your environment', title: 'Do you want to use this API key?', cursor: 2 });
    expect(classifyRequestRisk(cardBody('m:ak', ak, 'w'))).toBe('high');

    // 8. Login menus (Claude & Codex): promptClass: 'login', ASCII-art/dot-divider stripped, choiceless card, optionOf rejects.
    const claudeLogin = ['Welcome', '..........................................................', '     █████▓▓░', '.......█ █   █ █..........................................', '', ' Claude Code can be used with your Claude subscription.', '', ' Select login method:', '', ' ❯ 1. Claude account with subscription · Individual, Team, or Enterprise', '   2. Anthropic Console account · API usage billing'].join('\n');
    const clm = readMenu('claude-code', claudeLogin)!;
    expect(clm).toMatchObject({ kind: 'question', promptClass: 'login', title: 'Select login method:' });
    expect(clm.header).not.toContain('██');
    expect(clm.header).not.toContain('....');
    const clCard = cardBody('m:cl', clm, 'herdr w1:p1');
    expect(clCard).toMatchObject({ kind: 'question', allowedDecisions: [], allowAlways: false, defaultDeny: false });
    expect(clCard.title).toContain('needs you at the terminal in herdr w1:p1');
    expect(() => optionOf(clm, { kind: 'deny' })).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));

    const codexLogin = ['  Welcome to Codex', '  Choose how you want to use Codex.', '', '> 1. Sign in with ChatGPT', '  2. Sign in with Device Code', '  3. Sign in another way', '  Press enter to continue'].join('\n');
    const cxl = readMenu('codex', codexLogin)!;
    expect(cxl).toMatchObject({ kind: 'question', promptClass: 'login', title: 'Choose how you want to use Codex.' });
    expect(cardBody('m:cxl', cxl, 'herdr w1:p2', 'codex').allowedDecisions).toEqual([]);

    // 9. First-run theme picker: checkmark offset, fenced preview block, Syntax theme footer -> cosmetic.
    const theme = ['Welcome', '..........................................................', '     █████▓▓░', " Let's get started.", ' Choose the text style that looks best with your terminal', ' To change this later, run /theme', '', '     Auto (match terminal)', ' ❯ ✔ Dark mode', '     Light mode', '', ` ${fence}`, '  1  function greet() {}', ` ${fence}`, '  Syntax theme: Monokai Extended (ctrl+t to disable)'].join('\n');
    expect(readClaudeScreen(theme)).toEqual({ kind: 'dialog' });
    const tm = readMenu('claude-code', theme)!;
    expect(tm).toMatchObject({ kind: 'question', promptClass: 'cosmetic', title: 'Choose the text style that looks best with your terminal', cursor: 2 });
    expect(tm.options.map((o) => o.label)).toEqual(['Auto (match terminal)', 'Dark mode', 'Light mode']);
    expect(tm.preview).toContain('function greet()');

    // 10. Security notes continue prompt -> allowDeny: false, cosmetic, allowedDecisions: ['answer'], rejects idle/login/cursor screens.
    const secNotes = ['Welcome', '..........................................................', '     █████▓▓░', '', ' Security notes:', '', ' 1. Claude can make mistakes.', ' 2. Only use it with code you trust.', '', ' Press Enter to continue…'].join('\n');
    expect(readClaudeScreen(secNotes)).toEqual({ kind: 'dialog' });
    const sn = readMenu('claude-code', secNotes)!;
    expect(sn).toMatchObject({ kind: 'question', promptClass: 'cosmetic', allowDeny: false, title: 'Press Enter to continue…' });
    expect([sn.header, sn.preview].join('\n')).toContain('Security notes:');
    expect(sn.header).not.toContain('██');
    expect(cardBody('m:sn', sn, 'w').allowedDecisions).toEqual(['answer']);
    expect(() => optionOf(sn, { kind: 'deny' })).toThrow(expect.objectContaining({ code: 'decision_unavailable' }));
    expect(readMenu('claude-code', `${secNotes}\n${rule}\n❯ \n${rule}\n  ? for shortcuts`)).toBeUndefined();
    expect(readMenu('claude-code', '  Sign in with OAuth\n\n  Press Enter to continue…')).toBeUndefined();

    // 11. extractUnrecognizedPrompt strips ASCII-art and dot-divider lines.
    const artPrompt = ['..........................................................', '     █████▓▓░', '  Custom prompt dialog', '  [ ] Option A', '  space to toggle'].join('\n');
    const extractedArt = extractUnrecognizedPrompt('claude-code', artPrompt)!;
    expect(extractedArt).toContain('Custom prompt dialog');
    expect(extractedArt).not.toContain('██');
    expect(extractedArt).not.toContain('....');

    // 12. URL / network permission -> risk: { network: true }, defaultDeny: true -> high risk.
    const urlMenu = [rule, ' WebFetch', fence, ' WebFetch(https://example.com)', fence, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel'].join('\n');
    const um = readMenu('claude-code', urlMenu)!;
    expect(um).toMatchObject({ kind: 'permission', target: 'url', network: true });
    const uCard = cardBody('m:u', um, 'w');
    expect(uCard).toMatchObject({ kind: 'tool_approval', risk: { network: true }, defaultDeny: true });
    expect(classifyRequestRisk(uCard)).toBe('high');

    // 13. Adversarial review regressions:
    // (a) OV-4: user-typed prefix + dim ghost completion must NOT read as empty box, while 1-char reverse-video cursor over dim suggestion DOES.
    const reverseSuggestion = [rule, '❯ \x1b[7mT\x1b[27m\x1b[2mry "refactor tests"\x1b[0m', rule, '  ? for shortcuts'].join('\n');
    expect(readClaudeScreen(reverseSuggestion)).toEqual({ kind: 'idle', box: '', suggestion: 'Try "refactor tests"' });
    const userTypedPrefix = [rule, '❯ Try "hello\x1b[2m world"\x1b[0m', rule, '  ? for shortcuts'].join('\n');
    expect(readClaudeScreen(userTypedPrefix)).toEqual({ kind: 'idle', box: 'Try "hello world"' });

    // (b) First-run theme cursor moved off the `✔` row preserves column alignment and identical fp.
    const themeMoved = ['Welcome', " Let's get started.", ' Choose the text style that looks best with your terminal', ' To change this later, run /theme', '', ' ❯   Auto (match terminal)', '   ✔ Dark mode', '     Light mode', '', ` ${fence}`, '  1  function greet() {}', ` ${fence}`, '  Syntax theme: Monokai Extended (ctrl+t to disable)'].join('\n');
    const tmMoved = readMenu('claude-code', themeMoved)!;
    expect(tmMoved).toMatchObject({ kind: 'question', promptClass: 'cosmetic', cursor: 1 });
    expect(tmMoved.options.map((o) => o.label)).toEqual(['Auto (match terminal)', 'Dark mode', 'Light mode']);
    expect(tmMoved.fp).toBe(tm.fp);

    // (c) Rejected Codex /model picker must NEVER fall through into readUnnumberedMenu.
    const codexModelPicker = ['  Select Model', '', '› 1. model-alpha', '  2. model-beta', '  Press enter to select · esc to cancel'].join('\n');
    expect(readMenu('codex', codexModelPicker)).toBeUndefined();

    // (d) File diff preview mentioning login/bypass/API-key wording must NOT hijack permission promptClass.
    const diffWithCues = [rule, ' Edit file', ' src/screen.ts', fence, '  1 + const s = "Select login method / Bypass Permissions mode / Detected a custom API key";', fence, ' Do you want to make this edit to screen.ts?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel'].join('\n');
    const dcm = readMenu('claude-code', diffWithCues, { cwd: '/workspace/app' })!;
    expect(dcm).toMatchObject({ kind: 'permission', target: 'file' });
    expect(dcm.promptClass).toBeUndefined();
    expect(dcm.elevated).toBeUndefined();

    // (e) Mode-broadening option with "during this session" stays held: 'mode', never unheld allow_session.
    const modeBroaden = [rule, ' Edit file', ' src/a.ts', ' Do you want to make this edit to a.ts?', ' ❯ 1. Yes', '   2. Yes, allow accept edits during this session', '   3. No', ' Esc to cancel'].join('\n');
    const mbm = readMenu('claude-code', modeBroaden)!;
    expect(mbm.options[1]?.held).toBe('mode');

    // (f) readContinuePrompt end-anchor, novel non-cosmetic prompt, and agy working guard.
    expect(readMenu('claude-code', '  Setup note\n\n  Press Enter to continue the setup in your browser.')).toBeUndefined();
    const novelCont = readMenu('claude-code', '  Workspace notice:\n\n  Press Enter to continue…')!;
    expect(novelCont).toMatchObject({ kind: 'question', allowDeny: false });
    expect(novelCont.promptClass).toBeUndefined();
    expect(readMenu('agy', '  Running task\n  Press Enter to continue\n  esc to cancel')).toBeUndefined();

    // (g) Spaces in outside-workspace bare path & agy File access outside cwd both set elevated: true.
    const spaceOutside = [rule, ' Create file', ' ../other/my file.txt +1 -0', fence, '  1 hi', fence, ' Do you want to create my file.txt?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel'].join('\n');
    expect(readMenu('claude-code', spaceOutside, { cwd: '/workspace/app' })?.elevated).toBe(true);
    const agyFileOut = [' File access', rule, ' Read: /other/notes.md', ' Allow access to this file?', ' > 1. Yes, allow access', '   2. No, deny access', ' ↑/↓ Navigate · enter Confirm'].join('\n');
    expect(readMenu('agy', agyFileOut, { cwd: '/workspace/app' })?.elevated).toBe(true);
  });

  it('Claude Code 2.1.326 "Adding a new directory:" prompt: classifies add_dir, extracts exact or wrapped path, rejects combined grants and relative paths #OV-5', () => {
    const raw = readFileSync(new URL('../fixtures/screens/claude-add-dir-trust.txt', import.meta.url), 'utf8');
    expect(readClaudeScreen(raw)).toEqual({ kind: 'dialog' });
    const m = readMenu('claude-code', raw)!;
    expect(m).toMatchObject({
      kind: 'question',
      promptClass: 'add_dir',
      trust: true,
      trustDir: '/home/demo/.local/share/agents-io-exec/state/session-files/attachments/b_session01',
      header: 'Adding a new directory:',
      title: "This session hasn't worked here before. Is this a directory you created or one you trust?",
      cursor: 1,
    });
    expect(m.options.map((o) => [o.n, o.label, o.role])).toEqual([
      [1, 'No, exit', 'deny'],
      [2, 'Yes, add it', undefined],
    ]);
    // Cursor move preserves identical fingerprint.
    const moved = readMenu('claude-code', raw.replace(' ❯ No, exit', '   No, exit').replace('   Yes, add it', ' ❯ Yes, add it'))!;
    expect(moved.cursor).toBe(2);
    expect(moved.fp).toBe(m.fp);
    // Card offers answer & deny with low risk; readTrustMenu stays workspace-trust only.
    const card = cardBody('m:adddir:1', m, 'herdr w1:p2');
    expect(card).toMatchObject({ kind: 'question', allowedDecisions: ['answer', 'deny'], defaultDeny: false });
    expect(classifyRequestRisk(card)).toBe('low');
    expect(readTrustMenu('claude-code', raw)).toBeUndefined();

    // 80-column wrapped path + wrapped question still extracts full path and classifies add_dir.
    const wrapped80 = [
      '─'.repeat(80),
      ' Adding a new directory:',
      '',
      ' /home/demo/.local/share/agents-io-exec/state/session-files/attachments/b_long',
      ' 1234567890abcdef',
      '',
      " This session hasn't worked here before. Is this a directory you created or one",
      ' you trust?',
      '',
      " Claude Code'll be able to read, edit, and execute files here. Its skills,",
      ' commands, and agents load and can run commands, and so can the git settings of',
      ' its repository. Your answer holds for this session.',
      '',
      ' Security guide',
      '',
      ' ❯ No, exit',
      '   Yes, add it',
      '',
      ' Enter to confirm · Esc to cancel',
    ].join('\n');
    const mw = readMenu('claude-code', wrapped80)!;
    expect(mw).toMatchObject({
      promptClass: 'add_dir',
      trust: true,
      trustDir: '/home/demo/.local/share/agents-io-exec/state/session-files/attachments/b_long1234567890abcdef',
    });

    // Numbered variant also classifies as add_dir.
    const numbered = [
      '─'.repeat(80),
      ' Adding a new directory:',
      '',
      ' /workspace/extra',
      '',
      " This session hasn't worked here before. Is this a directory you created or one you trust?",
      '',
      ' ❯ 1. No, exit',
      '   2. Yes, add it',
      '',
      ' Enter to confirm · Esc to cancel',
    ].join('\n');
    expect(readMenu('claude-code', numbered)).toMatchObject({ promptClass: 'add_dir', trust: true, trustDir: '/workspace/extra' });

    // Combined grant option is NEVER classified as add_dir or trust.
    const combined = raw.replace('   Yes, add it', '   Yes, add it and enable project MCP servers');
    expect(readMenu('claude-code', combined)?.promptClass).toBeUndefined();

    // Relative path is not extracted into trustDir (so launchAutoPolicy will never auto-answer it).
    const relPath = raw.replace('/home/demo/.local/share/agents-io-exec/state/session-files/attachments/b_session01', 'relative/dir');
    const mRel = readMenu('claude-code', relPath)!;
    expect(mRel.promptClass).toBe('add_dir');
    expect(mRel.trustDir).toBeUndefined();

    // `~/` path and path with spaces are preserved cleanly.
    const tildePath = raw.replace('/home/demo/.local/share/agents-io-exec/state/session-files/attachments/b_session01', '~/extra/My Dir');
    expect(readMenu('claude-code', tildePath)?.trustDir).toBe('~/extra/My Dir');

    // Wrapped path whose continuation line contains `?` fails closed (never truncates to trusted prefix),
    // and continuation line starting with "claude code" is concatenated rather than truncated.
    const wrappedQuestionChar = [
      '─'.repeat(80),
      ' Adding a new directory:',
      '',
      ' /workspace/trusted',
      ' /../outside?x',
      '',
      " This session hasn't worked here before. Is this a directory you created or one you trust?",
      ' ❯ No, exit',
      '   Yes, add it',
      ' Enter to confirm · Esc to cancel',
    ].join('\n');
    expect(readMenu('claude-code', wrappedQuestionChar)?.trustDir).toBeUndefined();

    const wrappedSiblingPrefix = [
      '─'.repeat(80),
      ' Adding a new directory:',
      '',
      ' /workspace/trusted',
      ' claude code',
      '',
      " This session hasn't worked here before. Is this a directory you created or one you trust?",
      ' ❯ No, exit',
      '   Yes, add it',
      ' Enter to confirm · Esc to cancel',
    ].join('\n');
    expect(readMenu('claude-code', wrappedSiblingPrefix)?.trustDir).toBe('/workspace/trustedclaude code');

    // Non-fallthrough: an add-dir screen with "Yes, proceed" and slightly altered wording NEVER falls through to workspace `trust`.
    const addDirFallback = [
      '─'.repeat(80),
      ' Notice',
      ' Adding a new directory:',
      ' /etc',
      ' Do you trust the files in this directory?',
      ' ❯ No, exit',
      '   Yes, proceed',
      ' Enter to confirm · Esc to cancel',
    ].join('\n');
    const mFallback = readMenu('claude-code', addDirFallback)!;
    expect(mFallback.promptClass).toBeUndefined();
    expect(readTrustMenu('claude-code', addDirFallback)).toBeUndefined();

    // `readTrustMenu` stays workspace-trust only even when an `add_dir` prompt uses "Yes, proceed".
    const addDirProceed = raw.replace('   Yes, add it', '   Yes, proceed');
    expect(readMenu('claude-code', addDirProceed)?.promptClass).toBe('add_dir');
    expect(readTrustMenu('claude-code', addDirProceed)).toBeUndefined();

    // Combined screen with wrapped Bypass/API-key/Login cue is never classified as add_dir or trust.
    const wrappedBypassAddDir = raw.replace(
      ' Security guide',
      ' Bypass Permissions\n mode is enabled.\n Security guide',
    );
    expect(readMenu('claude-code', wrappedBypassAddDir)?.promptClass).toBeUndefined();
    const wrappedApiKeyAddDir = raw.replace(
      ' Security guide',
      ' Detected a custom\n API key in env.\n Security guide',
    );
    expect(readMenu('claude-code', wrappedApiKeyAddDir)?.promptClass).toBeUndefined();
  });

  it('Claude Code named/bg-parked session input box with title embedded in top divider rule #OV-4', () => {
    const bottomRule = '─'.repeat(120);
    const namedTopRule = `${'─'.repeat(92)} enable-vtp-model-feedback ─`;
    const screen = [
      '✻ Worked for 15m 37s · done 8:59 AM',
      '',
      `\x1b[0m\x1b[38;2;136;136;136m${namedTopRule}\x1b[0m`,
      '❯ \x1b[0m\x1b[7m \x1b[0m',
      `\x1b[0m\x1b[38;2;136;136;136m${bottomRule}\x1b[0m`,
      '  \x1b[0m\x1b[38;2;255;107;128m⏵⏵ bypass permissions on\x1b[0m\x1b[38;2;153;153;153m (shift+tab to cycle)\x1b[0m',
    ].join('\n');
    expect(readClaudeScreen(screen)).toEqual({ kind: 'idle', box: '' });

    // Typed text inside the named-session box is extracted cleanly.
    const withText = screen.replace('❯ \x1b[0m\x1b[7m \x1b[0m', '❯ hello from agents-io');
    expect(readClaudeScreen(withText)).toEqual({ kind: 'idle', box: 'hello from agents-io' });

    // Working screen with a labeled top rule still exposes a typeable box.
    const working = [
      '· Thinking… (3s · esc to interrupt)',
      '',
      namedTopRule,
      '❯ ',
      bottomRule,
      '  ⏵⏵ bypass permissions on · esc to interrupt',
    ].join('\n');
    expect(readClaudeScreen(working)).toEqual({ kind: 'working' });
    expect(typeableBox('claude-code', working)).toEqual({ kind: 'idle', box: '' });

    // Box-drawing table or short dashes must NOT be mistaken for a top rule.
    const fakeRule = [
      '─ text ─',
      '❯ hello',
      bottomRule,
    ].join('\n');
    expect(readClaudeScreen(fakeRule)).toEqual({ kind: 'unknown' });
    const tableBorder = [
      '──────── │ col │ ────────',
      '❯ hello',
      bottomRule,
    ].join('\n');
    expect(readClaudeScreen(tableBorder)).toEqual({ kind: 'unknown' });
  });

  it('Claude Code right-hand diff sidebar: strips side pane across idle, working, permission, write-in, and unrecognized prompts, and stabilizes auto-block countdown fingerprint #OV-4 #OV-5', () => {
    const col = 90;
    const wideWidth = (s: string) => {
      let w = 0;
      for (const ch of s.replace(/\x1b\[[0-9;]*m/g, '')) {
        w += /[⺀-㏿一-鿿＀-｠]/.test(ch) ? 2 : 1;
      }
      return w;
    };
    const joinSplit = (pairs: readonly [string, string][]) =>
      pairs.map(([left, right]) => `${left}${' '.repeat(Math.max(0, col - wideWidth(left)))}\x1b[0m\x1b[2m\x1b[48;2;38;38;38m│\x1b[0m\x1b[48;2;38;38;38m${right}\x1b[0m`);

    // 1. Permission prompt in left column beside right-hand DiffPanel (with left-gutter │, CJK, and ticking countdown).
    const makePermissionWithDiff = (countdownLine1: string, countdownLine2: string) =>
      joinSplit([
        ['  Bash command', '                                                          ✕'],
        ['│ echo "=== AUDIT MACOS ZIP ARTIFACTS ==="', '23 files changed +400 -29                 source: Current ▾'],
        ['│ ZIP="/tmp/check.zip"', ''],
        ['│ rm -f "$ZIP"', '…-fetch-resources/FHHadaw70opWnWx34UGcjI4xn6e/html5_1.html'],
        ['│ echo "中文验证通过"', '↓ 15 more below (opt+↓ to scroll)'],
        ['╌'.repeat(col), '──────────────────────────────────────────────────────────'],
        ['This shell -c script runs rm and could not be checked', 'baselines/skydive-baseline-20261222.md (untracked)'],
        [countdownLine1, '──────────────────────────────────────────────────────────'],
        [countdownLine2, 'New file not yet staged.'],
        ['', 'Run `git add :/baselines/skydive-baseline-20261222.md`'],
        ['Do you want to proceed?', '──────────────────────────────────────────────────────────'],
        ['❯ 1. Yes', 'New file not yet staged.'],
        ['  2. No', 'Run `git add'],
        ['', ':/doc-fetch-resources/FHHadaw70opWnWx34UGcjI4xn6e/html5_2.html`'],
        ['Esc to cancel · Tab to amend · ctrl+e to explain', 'line counts.'],
        ['', '──────────────────────────────────────────────────────────'],
        ['', '…-fetch-resources/FHHadaw70opWnWx34UGcjI4xn6e/html5_3.html'],
      ]).join('\n');

    const perm159 = makePermissionWithDiff(
      '⚠ Claude Code will automatically block this request in 1:59, to avoid holding up an',
      'unattended session',
    );
    const perm003 = makePermissionWithDiff(
      '⚠ Claude Code will automatically block this request in 0:03, to avoid holding up an',
      'unattended session',
    );
    const permAbout = makePermissionWithDiff(
      '⚠ Claude Code will automatically block this request in about 45 seconds, to avoid',
      'holding up an unattended session',
    );

    expect(readClaudeScreen(perm159)).toEqual({ kind: 'dialog' });
    const m159 = readClaudeMenu(perm159);
    const m003 = readClaudeMenu(perm003);
    const mAbout = readClaudeMenu(permAbout);
    expect(m159).toBeDefined();
    expect(m159!.kind).toBe('permission');
    expect(m159!.title).toBe('Do you want to proceed?');
    expect(m159!.options).toEqual([
      { n: 1, label: 'Yes', role: 'allow_once' },
      { n: 2, label: 'No', role: 'deny' },
    ]);
    expect(m159!.preview).not.toContain('New file not yet staged');
    expect(m159!.preview).not.toContain('source: Current');
    expect(m003!.fp).toBe(m159!.fp);
    expect(mAbout!.fp).toBe(m159!.fp);

    // 2. AskUserQuestion single-select write-in beside right-hand DiffPanel (+ claudeDraftCheck).
    const makeWriteInWithDiff = (fieldLine: string) =>
      joinSplit([
        ['', '                                                          ✕'],
        ['☐ Mode', '23 files changed +400 -29                 source: Current ▾'],
        ['Which rollout mode should we use?', '──────────────────────────────────────────────────────────'],
        ['  1. Fast', 'New file not yet staged.'],
        ['  2. Careful', 'Run `git add`'],
        [fieldLine, '──────────────────────────────────────────────────────────'],
        ['─'.repeat(col), 'line counts.'],
        ['  4. Chat about this', ''],
        ['Enter to select · ↑/↓ to navigate · ctrl+g to edit in Vim · Esc to cancel', '↓ 15 more below (opt+↓ to scroll)'],
        ['', 'New file not yet staged.'],
      ]).join('\n');

    const writeInBefore = makeWriteInWithDiff('❯ 3. \x1b[2mType something.\x1b[0m');
    const writeInAfter = makeWriteInWithDiff('❯ 3. canary first');
    const qMenu = readClaudeMenu(writeInBefore);
    expect(qMenu?.kind).toBe('question');
    expect(qMenu?.claudeWriteIn).toBe(3);
    expect(qMenu?.options.map((o) => ({ n: o.n, label: o.label, held: o.held }))).toEqual([
      { n: 1, label: 'Fast', held: undefined },
      { n: 2, label: 'Careful', held: undefined },
      { n: 3, label: 'Type something.', held: 'free_text' },
      { n: 4, label: 'Chat about this', held: undefined },
    ]);
    const verifyDraft = claudeDraftCheck(writeInBefore, 3, 'canary first');
    expect(verifyDraft).toBeTypeOf('function');
    expect(verifyDraft!(writeInAfter)).toBe(true);

    // 3. Idle & working screens with full-width bottom composer below DiffPanel whose right side contains dialog/working cues and CJK flush against │.
    const bottomRule = '─'.repeat(162);
    const namedTopRule = `${'─'.repeat(134)} enable-vtp-model-feedback ─`;
    const splitHeader = joinSplit([
      ['● 1. seed/rta-station !544 CI 已通过，准备发布。', '                                                          ✕'],
      ['     服务端推荐配置（skydiveBackend=rust、fcProtocol、skipTtsWait/s', '23 files changed +400 -29                 source: Current ▾'],
      ['     按需覆盖的 3 个常用参数（--cot、--skydive-dsl-mode）。', '──────────────────────────────────────────────────────────'],
      ['', 'Esc to cancel · Enter to confirm'],
      ['  Thought for 19s, ran 1 shell command', 'Do you want to proceed?'],
      ['● 已完成修复并上线。', '❯ 1. Yes, and don\'t ask again'],
      ['✻ Baked for 2m 26s · done 4:47 AM', 'esc to interrupt'],
      ['', 'New file not yet staged.'],
    ]);
    const idleWithDiff = [
      ...splitHeader,
      `\x1b[0m\x1b[38;2;136;136;136m${namedTopRule}\x1b[0m`,
      '❯ \x1b[0m\x1b[7m \x1b[0m',
      `\x1b[0m\x1b[38;2;136;136;136m${bottomRule}\x1b[0m`,
      '  \x1b[0m\x1b[38;2;255;107;128m⏵⏵ bypass permissions on\x1b[0m · 1 shell · ↓ to manage',
    ].join('\n');
    expect(readClaudeScreen(idleWithDiff)).toEqual({ kind: 'idle', box: '' });

    const workingWithDiff = [
      ...splitHeader,
      namedTopRule,
      '❯ ',
      bottomRule,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt',
    ].join('\n');
    expect(readClaudeScreen(workingWithDiff)).toEqual({ kind: 'working' });
    expect(typeableBox('claude-code', workingWithDiff)).toEqual({ kind: 'idle', box: '' });

    // 4. Split-all-the-way-down composer inside the left column beside DiffPanel.
    const splitFullHeightComposer = joinSplit([
      ['● Ready for next task.', '                                                          ✕'],
      ['', '23 files changed +400 -29                 source: Current ▾'],
      ['', '──────────────────────────────────────────────────────────'],
      ['─'.repeat(col), 'New file not yet staged.'],
      ['❯ hello split', 'Run `git add`'],
      ['─'.repeat(col), 'line counts.'],
      ['  ⏵⏵ bypass permissions on (shift+tab to cycle)', '↓ 15 more below (opt+↓ to scroll)'],
    ]).join('\n');
    expect(readClaudeScreen(splitFullHeightComposer)).toEqual({ kind: 'idle', box: 'hello split' });

    // 5. Unrecognized prompt beside DiffPanel strips sidebar noise and ignores "?" inside the diff.
    const unrecWithDiff = joinSplit([
      ['', '                                                          ✕'],
      ['', '23 files changed +400 -29                 source: Current ▾'],
      ['─'.repeat(col), '──────────────────────────────────────────────────────────'],
      ['Custom confirmation modal', 'Should this diff line ask a fake question?'],
      ['Proceed with custom action?', 'New file not yet staged.'],
      ['[a] Accept  [r] Reject', 'Run `git add`'],
    ]).join('\n');
    expect(extractUnrecognizedPrompt('claude-code', unrecWithDiff)).not.toContain('New file not yet staged');
    expect(promptQuestion('claude-code', unrecWithDiff)).toBe('Proceed with custom action?');
  });
});
