/*
 * What a Claude Code terminal UI's screen says, for typed input (docs/design/observe-only §5.3 steps
 * 2, 5 and 7, increment 4): pure, from the pane's visible text as herdr reads it (`pane read --source
 * visible`, plain). Only what the input guard needs: whether the bottom shows the idle input box and
 * what it holds, a dialog (a numbered menu with its cursor, a "Do you want to …" box), the working
 * cue (`esc to interrupt`), else unknown. Menus as cards (their choices and keys) come with increment
 * 5, which extends this file.
 *
 * The input box, as Claude Code 2.1 draws it (check against the installed version): between two
 * horizontal rules, its first line starting with the prompt mark `>` (or `❯`), continuation lines
 * indented; or, in older versions, a rounded box `╭─╮ │ > … │ ╰─╯`. Below it a footer (`? for
 * shortcuts`, the mode line) or, while the box holds `/…` or `@…`, the command or file list Claude
 * Code draws under it: up to `FOOTER_MAX` lines (check the list's length against the installed
 * version). An empty box may show a dim suggestion (`Try "…"`), which plain text cannot tell from
 * typed text: it is taken as empty (`suggestion` keeps its text, so our own input of that shape can
 * still be entered). A person who typed exactly `Try "…"` would get our paste after it: a known edge
 * (OV-4), which the exact-box check before Enter (step 5) still keeps from being sent. A long paste
 * shows collapsed as `[Pasted text #N +M lines]`. Raw screen text never leaves the executor (OV-10):
 * only the verdict.
 */

export type ClaudeScreen =
  | { kind: 'idle'; box: string; suggestion?: string }
  | { kind: 'dialog' }
  | { kind: 'working' }
  | { kind: 'unknown' };

/** How many bottom lines are looked at (the read asks herdr for this many). */
export const SCREEN_LINES = 40;

const RULE = /^\s*─{8,}\s*$/;
const TOP = /^\s*╭─+╮\s*$/;
const BOTTOM = /^\s*╰─+╯\s*$/;
const PROMPT = /^\s*[>❯](?:\s|$)/;
const SIDE = /^\s*│(.*)│\s*$/;
/** Lines below the box that are its footer (shortcuts, modes, hints, the `/` or `@` list): at most this many. */
const FOOTER_MAX = 14;
/** A menu's cursor line (`❯ 1. Yes`), or a question box's own words. */
const DIALOG = [/^\s*[│ ]*\s*❯\s*\d+\.\s/, /Do you want to (proceed|make this edit|create|allow|run)/i, /Would you like to proceed/i, /\bEsc to cancel\b/i, /Enter to confirm/i, /Yes, and don't ask again/i];
const WORKING = /esc to interrupt/i;
const SUGGESTION = /^Try "[^"]*"$/;

const strip = (l: string) => l.replace(/\s+$/, '');

/** The screen's verdict. */
export function readClaudeScreen(text: string): ClaudeScreen {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(strip).slice(-SCREEN_LINES);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (!lines.length) return { kind: 'unknown' };
  const box = findBox(lines);
  const tail = lines.slice(Math.max(0, lines.length - FOOTER_MAX - 9));
  // The spinner line sits right above the box while a turn runs (the box takes typing then, queued).
  if (tail.some((l) => WORKING.test(l))) return { kind: 'working' };
  const below = box ? lines.slice(box.end + 1) : tail;
  if (below.some((l) => DIALOG.some((d) => d.test(l)))) return { kind: 'dialog' };
  if (!box) return tail.some((l) => DIALOG.some((d) => d.test(l))) ? { kind: 'dialog' } : { kind: 'unknown' };
  // A menu drawn between rules whose cursor line reads like the prompt (`❯ 1. Yes`) is a dialog, never the box (the safe side).
  if (DIALOG[0]!.test(lines[box.start + 1] ?? '')) return { kind: 'dialog' };
  // A dialog drawn above the box (a question tool's choices) shows its cursor between the last answer and the box.
  const above = lines.slice(Math.max(0, box.start - 12), box.start);
  if (above.some((l) => DIALOG[0]!.test(l))) return { kind: 'dialog' };
  return SUGGESTION.test(box.text) ? { kind: 'idle', box: '', suggestion: box.text } : { kind: 'idle', box: box.text };
}

/** The bottom-most input box: its lines (start..end, borders included) and its text (lines joined with `\n`). */
function findBox(lines: string[]): { start: number; end: number; text: string } | undefined {
  // The box is near the bottom: at most a footer below its closing line.
  for (let end = lines.length - 1; end >= Math.max(0, lines.length - 1 - FOOTER_MAX - 1); end -= 1) {
    const l = lines[end]!;
    if (RULE.test(l)) {
      // Rules: `─────`, `> text`, continuation lines, `─────`.
      let start = end - 1;
      while (start >= 0 && !RULE.test(lines[start]!)) start -= 1;
      if (start < 0 || end - start < 2) continue;
      const body = lines.slice(start + 1, end);
      if (!PROMPT.test(body[0]!)) continue;
      return { start, end, text: boxText(body) };
    }
    if (BOTTOM.test(l)) {
      let start = end - 1;
      while (start >= 0 && !TOP.test(lines[start]!)) start -= 1;
      if (start < 0 || end - start < 2) continue;
      const body = lines.slice(start + 1, end).map((x) => SIDE.exec(x)?.[1] ?? x);
      if (!PROMPT.test(body[0]!)) continue;
      return { start, end, text: boxText(body) };
    }
  }
  return undefined;
}

function boxText(body: string[]): string {
  const first = body[0]!.replace(PROMPT, '');
  return [first, ...body.slice(1)].map((l) => l.trim()).join('\n').trim();
}

/** The collapsed form Claude Code shows for a long paste. */
const COLLAPSED = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/;

/** The box shows a collapsed paste (`[Pasted text #N +M lines]`). */
export const isCollapsed = (box: string): boolean => COLLAPSED.test(box.trim());

/** Whitespace never decides (the box wraps at the terminal's width): compared without it. */
const squash = (s: string) => s.replace(/\s+/g, '');

/**
 * The box holds exactly `text` and nothing else (§5.3 step 5): the same characters (whitespace, and
 * where the box wrapped, aside), or Claude Code's collapsed placeholder for a paste of that many
 * lines.
 */
export function boxHolds(box: string, text: string): boolean {
  const b = box.trim();
  const m = COLLAPSED.exec(b);
  if (m) {
    const lines = text.split('\n').length;
    // `+M lines`: the lines after the first, or all of them (check against the installed version); without a count, a long single line.
    return m[1] === undefined ? lines === 1 && text.length > 200 : lines > 1 && (Number(m[1]) === lines - 1 || Number(m[1]) === lines);
  }
  return squash(b) === squash(text) && squash(text) !== '';
}
