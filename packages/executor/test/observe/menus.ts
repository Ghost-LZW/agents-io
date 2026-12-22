/*
 * Hand-written Claude Code 2.1 screens with a menu at the bottom (docs/design/observe-only §6, §12
 * "Screen"; check against the installed version): a Bash permission menu between rules, an edit
 * menu in a rounded box, an AskUserQuestion question with option descriptions, a plan's approval, and the working
 * screen of a running turn. `cursor` is the option the `❯` is on. Nothing here is recorded from a
 * real screen.
 */

export const RULE = '─'.repeat(60);
export const HEAD = ['╭───────────────────────────────╮', '│ ✻ Welcome to Claude Code!     │', '╰───────────────────────────────╯', '', '> list the sources', '⏺ I will list them.', ''];

export type MenuName = 'bash' | 'bash-rm' | 'edit' | 'question' | 'yes-no' | 'plan';

const pad = (l: string, w = 70) => `│ ${l.padEnd(w)} │`;

/** The options each menu shows (its labels), for the fake herdr's cursor. */
export const MENU_OPTIONS: Record<MenuName, string[]> = {
  bash: ['Yes', "Yes, and don't ask again for ls commands in /work", 'No, and tell Claude what to do differently (esc)'],
  'bash-rm': ['Yes', "Yes, and don't ask again for rm commands in /work", 'No, and tell Claude what to do differently (esc)'],
  edit: ['Yes', 'Yes, allow all edits during this session (shift+tab)', 'No, and tell Claude what to do differently (esc)'],
  question: ['Red', 'Blue', 'Type something.', 'Chat about this'],
  'yes-no': ['Yes', 'No'],
  plan: ['Yes, and auto-accept edits (shift+tab)', 'Yes, and manually approve edits', 'No, keep planning'],
};

/** A screen showing `name` with its cursor on option `cursor`. */
export function menuScreen(name: MenuName, cursor = 1): string {
  const opts = MENU_OPTIONS[name].map((l, i) => `${i + 1 === cursor ? '❯' : ' '} ${i + 1}. ${l}`);
  switch (name) {
    case 'bash':
    case 'bash-rm':
      return [...HEAD, RULE, ' Bash command', '', name === 'bash' ? '   ls -la src' : '   rm -rf build', name === 'bash' ? '   List the source files' : '   Remove the build output', '', ' Do you want to proceed?', ...opts.map((o) => ` ${o}`), '', ' Esc to cancel'].join('\n');
    case 'plan':
      return [...HEAD, RULE, ' Ready to code?', '', ' Here is the plan:', '   - change the button', '', ' Would you like to proceed?', '', ...opts.map((o) => ` ${o}`)].join('\n');
    case 'yes-no':
      return [...HEAD, RULE, ' Bash command', '', '   make test', '', ' Do you want to proceed?', ...opts.map((o) => ` ${o}`)].join('\n');
    case 'edit':
      return [...HEAD, `╭${'─'.repeat(72)}╮`, pad('Edit file'), pad('src/app.ts'), pad('  1 - const a = 1;'), pad('  1 + const a = 2;'), pad(''), pad('Do you want to make this edit to app.ts?'), ...opts.map((o) => pad(o)), `╰${'─'.repeat(72)}╯`].join('\n');
    case 'question':
      return [
        ...HEAD,
        RULE,
        ' ☐ Color',
        '',
        ' Which color should the button be?',
        '',
        ` ${opts[0]}`,
        '      Warm and loud',
        ` ${opts[1]}`,
        '      Calm',
        ` ${opts[2]}`,
        RULE,
        ` ${opts[3]}`,
        '',
        ' Enter to select · ↑/↓ to navigate · Esc to cancel',
      ].join('\n');
  }
}

/** A running turn: the spinner line above the box (the box takes typing then). */
export function workingScreen(): string {
  return [...HEAD, '✻ Listing… (3s · esc to interrupt)', '', RULE, '> ', RULE, '  ? for shortcuts'].join('\n');
}

/** The idle box, empty. */
export function idleScreen(box = ''): string {
  return [...HEAD, RULE, `> ${box}`, RULE, '  ? for shortcuts'].join('\n');
}
