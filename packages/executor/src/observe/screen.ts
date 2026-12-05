import { createHash } from 'node:crypto';

/*
 * What a Claude Code terminal UI's screen says, for typed input (docs/design/observe-only §5.3 steps
 * 2, 5 and 7, increment 4): pure, from the pane's visible text as herdr reads it (`pane read --source
 * visible`, plain). Only what the input guard needs: whether the bottom shows the idle input box and
 * what it holds, a dialog (a numbered menu with its cursor, a "Do you want to …" box), the working
 * cue (`esc to interrupt`), else unknown. Menus as cards (increment 5, §6): `readClaudeMenu` below.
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
/** Terminal escape sequences (`pane read --ansi`): CSI (colours, cursor), OSC (titles, links), and single ESC pairs. */
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const plain = (l: string) => l.replace(ESCAPES, '');
/**
 * A line's text that is not drawn dim (SGR 2): Claude Code draws its suggested next prompt dim in the
 * empty box (seen as `❯ ESC[2mcat when.txt ESC[0m` on Claude Code 2.1), and a person's typing plain.
 */
function undimmed(raw: string): string {
  let dim = false;
  let out = '';
  for (const part of raw.split(/(\x1b\[[0-9;]*m)/)) {
    const sgr = /^\x1b\[([0-9;]*)m$/.exec(part);
    if (sgr) {
      for (const p of (sgr[1] || '0').split(';')) {
        if (p === '' || p === '0' || p === '22') dim = false;
        else if (p === '2') dim = true;
      }
      continue;
    }
    if (!dim) out += plain(part);
  }
  return out;
}

/** The screen's verdict. */
export function readClaudeScreen(text: string): ClaudeScreen {
  const raw = text.replace(/\r\n?/g, '\n').split('\n').slice(-SCREEN_LINES);
  const lines = raw.map((l) => strip(plain(l)));
  while (lines.length && lines[lines.length - 1] === '') {
    lines.pop();
    raw.pop();
  }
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
  // With colours (`pane read --ansi`): text drawn dim in the box is Claude Code's suggestion, not typing.
  const body = raw.slice(box.start + 1, box.end);
  if (body.some((l) => l.includes('\x1b'))) {
    const typed = boxText(body.map((l) => strip(undimmed(l))).map((l, i) => (i === 0 && !PROMPT.test(l) ? `❯ ${l}` : l)));
    if (typed === '' && box.text !== '') return { kind: 'idle', box: '', suggestion: box.text };
    if (typed !== '') return { kind: 'idle', box: box.text };
  }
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

// ---- menus as cards (docs/design/observe-only §6, increment 5) ----

/*
 * A menu Claude Code draws at the bottom of its screen while it waits (check against the installed
 * version): a permission menu (a header such as `Bash command` or `Edit file`, what it would run or
 * change, `Do you want to proceed?`, then `❯ 1. Yes` / `2. Yes, and don't ask again …` / `3. No, and
 * tell Claude what to do differently (esc)`), or a question with numbered options (AskUserQuestion,
 * the plan approval), each option maybe with an indented description line, a key hint below
 * (`Enter to select · ↑/↓ to navigate · Esc to cancel`). Drawn between rules or in a rounded box.
 *
 * Recognised only when it is surely a live menu (the safe side: else the choiceless request stays):
 * 2 to 9 options numbered 1..n, exactly one cursor (`❯`), nothing below them but their descriptions
 * and at most 4 lines (a key hint, a border): no input box, footer or working cue there (an answer's
 * Markdown list, or a person typing `1. …` in the box, fails this); no checkbox options (a
 * multi-select is not answered from here). Its fingerprint hashes what it shows but its cursor (the
 * header, what it asks about, the question, the options), so an arrow keeps it and any other change
 * does not (two menus showing the same text are the same menu to it: `cards.ts` also ties a card to
 * its turn and to the transcript's tool results). Some options are left to the terminal (`held`): a
 * "don't ask again" that Claude Code keeps beyond its session (a Bash command's, a domain's, an MCP
 * server's rule in its settings; only its edit menu's "during this session" is offered, and that one
 * accepts every edit for the rest of its session), a question's free-text choice, a choice that
 * changes the permission mode. Raw screen text never leaves the executor (OV-10): only this verdict,
 * as the card.
 */

/** What an option of a permission menu does: the decision it is (`allow_once` Yes, `allow_session` Yes and don't ask again, `deny` No). */
export type MenuRole = 'allow_once' | 'allow_session' | 'deny';

/**
 * Why an option is left to the terminal (never pressed from a card): `persists` a "don't ask again"
 * that Claude Code keeps beyond its session (a rule in its settings: a command's, a domain's, a
 * server's), `free_text` a choice that opens its own text field (`Type something.`), `mode` a choice
 * that changes its permission mode (a plan's "auto-accept edits", "bypass permissions").
 */
export type MenuHeld = 'persists' | 'free_text' | 'mode';

export interface MenuOption {
  n: number;
  label: string;
  description?: string;
  role?: MenuRole;
  /** Shown on the card but never pressed from it (the person chooses it in the terminal). */
  held?: MenuHeld;
}

export interface ClaudeMenu {
  /** `permission`: a tool's Yes / don't ask again / No; `question`: any other numbered choice. */
  kind: 'permission' | 'question';
  /** A permission menu's subject: `file` an edit or a write, `tool` a command or another tool. */
  target?: 'file' | 'tool';
  header?: string;
  title: string;
  /** What it asks about (the command, the file and its change), as shown. */
  preview?: string;
  options: MenuOption[];
  /** The option the cursor is on. */
  cursor: number;
  fp: string;
}

const OPTION = /^(\s*)(❯\s*)?(\d)[.)]\s+(\S.*?)\s*$/;
const BORDER = /^\s*[╭╰][─╌]+[╮╯]\s*$/;
const FOOTER = /\? for shortcuts/;
const CHECKBOX = /^(\[[ xX✓✔]?\]|[☐☑☒◯◉●○])\s/;
const ALLOW_ONCE = /^yes(, proceed)?\.?$/i;
const ALLOW_SESSION = /^yes, (and )?((don'?t|do not) ask again|always allow|allow all\b.*\bduring this session)/i;
/** A "don't ask again" that ends with Claude Code's session (its edit menu's): the only one a card offers as `allow_session`. */
const SESSION_ONLY = /\bduring this session\b/i;
/** A question's option that opens Claude Code's own text field. */
const FREE_TEXT = /^(type something|type here|other \(type)/i;
/** A question's option that changes Claude Code's permission mode (a plan's approval). */
const MODE = /\b(auto-accept|accept edits|bypass permissions|dangerously|don'?t ask again|auto mode)\b/i;
/** A permission menu's other "Yes, and …" (Claude Code 2.1: "Yes, and switch to auto mode"): shown, left to the terminal. */
const YES_AND = /^yes, and\b/i;
const DENY = /^no\b/i;
const FILE = /\b(make this edit|edit|create|write|overwrite)\b/i;

/** One screen line without the rounded box's sides. */
const inner = (l: string): string => SIDE.exec(l)?.[1]?.replace(/\s+$/, '') ?? l;

/** The menu at the bottom of the screen, when there surely is one; else undefined. */
export function readClaudeMenu(text: string): ClaudeMenu | undefined {
  // Escape sequences off (the pane is read with `--ansi`, `readClaudeScreen`).
  const raw = text.replace(/\r\n?/g, '\n').split('\n').map((l) => strip(plain(l))).slice(-SCREEN_LINES);
  while (raw.length && raw[raw.length - 1] === '') raw.pop();
  const lines = raw.map(inner);
  // The last option: near the bottom.
  let last = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 1 - 16); i -= 1) {
    if (OPTION.test(lines[i]!)) {
      last = i;
      break;
    }
  }
  if (last < 0) return undefined;
  // Upward over consecutive numbers, the lines between two options being the upper one's description.
  const found: { i: number; n: number; label: string; cursor: boolean; col: number; desc: string[] }[] = [];
  let pending: string[] = [];
  let blanks = 0;
  for (let i = last; i >= 0; i -= 1) {
    const l = lines[i]!;
    const m = OPTION.exec(l);
    if (m) {
      const n = Number(m[3]);
      const want = found.length ? found[found.length - 1]!.n - 1 : n;
      if (n !== want) return undefined;
      found.push({ i, n, label: m[4]!, cursor: m[2] !== undefined, col: l.length - l.trimStart().length + (m[2]?.length ?? 0) + 3, desc: pending.reverse() });
      pending = [];
      blanks = 0;
      if (n === 1) break;
      continue;
    }
    if (l.trim() === '') {
      if (++blanks > 1) return undefined;
      continue;
    }
    blanks = 0;
    // Only an indented line under an option is its description.
    if (!found.length || l.length - l.trimStart().length < 3) return undefined;
    pending.push(l.trim());
  }
  if (!found.length || found[found.length - 1]!.n !== 1) return undefined;
  const opts = found.reverse();
  if (opts.length < 2 || opts.length > 9) return undefined;
  if (opts.filter((o) => o.cursor).length !== 1) return undefined;
  if (opts.some((o) => CHECKBOX.test(o.label))) return undefined;
  // Below the last option: its description, then at most 4 lines, none the input box, its footer, or the working cue.
  const lastCol = opts[opts.length - 1]!.col;
  const below = lines.slice(last + 1);
  let k = 0;
  const lastDesc: string[] = [];
  while (k < below.length && below[k]!.trim() !== '' && below[k]!.length - below[k]!.trimStart().length >= lastCol - 1 && !BORDER.test(raw[last + 1 + k]!)) lastDesc.push(below[k++]!.trim());
  const rest = below.slice(k).filter((l, j) => l.trim() !== '' && !BORDER.test(raw[last + 1 + k + j]!));
  if (rest.length > 4) return undefined;
  if (below.some((l, j) => RULE.test(raw[last + 1 + j]!) || PROMPT.test(l) || FOOTER.test(l) || WORKING.test(l))) return undefined;
  opts[opts.length - 1]!.desc = lastDesc;
  // The question: the first line above the options; what it asks about: the lines above it, up to the menu's top.
  let t = opts[0]!.i - 1;
  while (t >= 0 && lines[t]!.trim() === '') t -= 1;
  if (t < 0 || RULE.test(raw[t]!) || BORDER.test(raw[t]!)) return undefined;
  const title = lines[t]!.trim();
  const body: string[] = [];
  for (let i = t - 1; i >= Math.max(0, t - 14); i -= 1) {
    if (RULE.test(raw[i]!) || BORDER.test(raw[i]!)) break;
    body.unshift(lines[i]!.trim());
  }
  while (body.length && body[0] === '') body.shift();
  while (body.length && body[body.length - 1] === '') body.pop();
  if (lines.slice(t).some((l) => WORKING.test(l))) return undefined;
  const header = body[0] || undefined;
  const preview = body.slice(1).join('\n').replace(/\n{3,}/g, '\n\n').trim() || undefined;
  const options: MenuOption[] = opts.map((o) => ({ n: o.n, label: o.label, ...(o.desc.length ? { description: o.desc.join(' ') } : {}) }));
  const cursor = opts.find((o) => o.cursor)!.n;
  // A permission menu: exactly one plain Yes, at most one "don't ask again", exactly one No, nothing else.
  const roleOf = (label: string): MenuRole | undefined => {
    const l = label.replace(/\s*\((esc|shift\+tab|tab)\)\s*$/i, '').trim();
    return ALLOW_ONCE.test(l) ? 'allow_once' : ALLOW_SESSION.test(l) ? 'allow_session' : DENY.test(l) ? 'deny' : undefined;
  };
  const roles = options.map((o) => roleOf(o.label));
  const count = (r: MenuRole) => roles.filter((x) => x === r).length;
  // Claude Code 2.1 adds other "Yes, and …" options (switch to auto mode): they keep it a permission menu, left to the terminal.
  const other = (i: number) => roles[i] === undefined && YES_AND.test(options[i]!.label) && MODE.test(options[i]!.label);
  const permission = roles.every((r, i) => r !== undefined || other(i)) && count('allow_once') === 1 && count('allow_session') <= 1 && count('deny') === 1;
  if (permission)
    options.forEach((o, i) => {
      const role = roles[i];
      if (role) o.role = role;
      else o.held = 'mode';
      if (o.role === 'allow_session' && !SESSION_ONLY.test(o.label)) o.held = 'persists';
    });
  else
    options.forEach((o) => {
      if (FREE_TEXT.test(o.label)) o.held = 'free_text';
      else if (MODE.test(o.label)) o.held = 'mode';
    });
  const kind = permission ? 'permission' : 'question';
  const target = permission ? (FILE.test(title) || FILE.test(header ?? '') ? 'file' : 'tool') : undefined;
  const fp = createHash('sha256')
    .update(JSON.stringify([kind, header ?? '', title, preview ?? '', options.map((o) => [o.n, o.label, o.description ?? ''])]))
    .digest('hex')
    .slice(0, 16);
  return { kind, ...(target ? { target } : {}), ...(header ? { header } : {}), title, ...(preview ? { preview } : {}), options, cursor, fp };
}
