import { createHash } from 'node:crypto';

/*
 * What a terminal agent UI's screen says, for typed input (docs/design/observe-only §5.3 steps 2, 5
 * and 7, increment 4) and menus as cards (increment 5, §6): pure, from the pane's visible text as
 * herdr reads it (`pane read --source visible --ansi`). Supports Claude Code (`claude-code`),
 * Antigravity CLI (`agy`), and Codex (`codex`).
 *
 * Raw screen text never leaves the executor except as the bounded prompt lines of an unrecognised
 * dialog on a choiceless "waiting in the terminal" request (OV-10): recognised screens emit only
 * the verdict (input guard) or the structured menu (cards).
 */

export type ScreenKind = 'claude-code' | 'agy' | 'codex';

export type PaneScreen =
  | { kind: 'idle'; box: string; suggestion?: string }
  | { kind: 'dialog' }
  | { kind: 'working' }
  | { kind: 'unknown' };

export type ClaudeScreen = PaneScreen;

/** How many bottom lines are looked at (the read asks herdr for this many). */
export const SCREEN_LINES = 40;

const RULE = /^\s*─{8,}\s*$/;
const TOP = /^\s*╭─+╮\s*$/;
const BOTTOM = /^\s*╰─+╯\s*$/;
const PROMPT = /^\s*[>❯](?:\s|$)/;
const SIDE = /^\s*│(.*)│\s*$/;
/** Lines below the box that are its footer (shortcuts, modes, hints, the `/` or `@` list): at most this many. */
const FOOTER_MAX = 14;
/** A menu's cursor line (`❯ 1. Yes`), or a question box's own words (Claude Code). */
const CLAUDE_DIALOG = [
  /^\s*[│ ]*\s*❯\s*\d+\.\s/,
  /Do you want to (proceed|make this edit|create|allow|run)/i,
  /Would you like to proceed/i,
  /\bEsc to cancel\b/i,
  /Enter to confirm/i,
  /Yes, and don't ask again/i,
  /Do you trust the files in this folder/i,
  /Quick safety check:.*trust/i,
];
const CLAUDE_WORKING = /esc to interrupt/i;
const CLAUDE_SUGGESTION = /^Try "[^"]*"$/;

/** Antigravity CLI (`agy`) screen cues. */
const AGY_FEEDBACK_Q = /How's the CLI experience so far\?/i;
const AGY_FEEDBACK_OPTS = /\[1\]\s*Good\s+\[2\]\s*Fine\s+\[3\]\s*Bad\s+\[0\]\s*Skip/i;
const AGY_PLACEHOLDER = /^(?:Auto mode|Plan mode|Accept edits):.*\(shift\+tab to cycle\)$/i;
const AGY_WORKING_FOOTER = /\besc to cancel\b/i;
const AGY_SPINNER = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+(?:Working|Loading|Generating|Thinking|Running|\d+\/\d+\s+steps)/i;
const AGY_START_NOTICE = /^\s*[┃│]\s*esc to dismiss\s*$/i;
const AGY_NAV_FOOTER = /↑\/↓\s*Navigate/i;
const AGY_CONFIRM_FOOTER = /↑\/↓\s*Navigate\b.*\benter\s+(?:Confirm|Select)\b/i;
const AGY_DIALOG_FOOTER = /(?:↑\/↓\s*Navigate|\benter\s+(?:Confirm|Select)\b|\besc\s+Skip\b|\bf\s+full diff\b|\be\s+edit\b)/i;
const AGY_PROMPT_QUESTION =
  /(?:Allow (?:access to this (?:file|URL)|creation of this file|calling this tool|administrator elevation|remote debugging|sandbox bypass)|Run this command\?|Accept this file edit|Do you trust the contents of this project\?|Requesting permission for:|Question\s+\d+\/\d+:)/i;

/** Codex CLI (`codex`) screen cues. */
const CODEX_PROMPT = /^[›>](?:\s|$)/;
const CODEX_MENU_LINE = /^[›>]\s*\d+[.)]\s/;
const CODEX_WORKING = /(?:\besc to interrupt\b|\btab to queue\b)/i;
const CODEX_STATUS = /^\s{1,4}\S.*·\s*(?:~\/?|\/|\.\.?\/|\d+%\s*(?:left|context))/i;
const CODEX_FOOTER = /(?:\?\s+for shortcuts|←\s*for agents|\bf2\s+to view\b|\b\d+%\s*context left\b)/i;
const CODEX_PLACEHOLDER = /^(?:Ask Codex to do anything|Ask a follow-up question|Explain this codebase|Improve documentation in @\S+|Summarize recent commits|Find and fix a bug in @\S+|Write tests for @\S+|Implement \{feature\})$/i;
const CODEX_DIALOG_FOOTER = /(?:Press enter to (?:confirm|continue|select|submit)|\b(?:enter|return)\s+(?:to\s+)?(?:continue|select|confirm|submit)\b|\besc\s+(?:to\s+)?(?:cancel|skip|back|go back|close|exit|dismiss)\b|\bq\s+to\s+(?:quit|close)\b|↑\/↓\s*(?:to\s+)?(?:navigate|scroll|move|select)|\bspace\s+to\s+toggle\b)/i;
const CODEX_PICKER_TITLE = /^\s*(?:Select Model(?:\s+and\s+Effort)?|Resume a previous session|Select a session|Select Approval(?:\s+Mode)?|Select Permissions?|Select Personality|Select Reasoning Effort|Switch Account)\s*$/i;
const CODEX_OVERLAY = /(?:\bT\s+R\s+A\s+N\s+S\s+C\s+R\s+I\s+P\s+T\b|^\s*(?:Select Model(?:\s+and\s+Effort)?|Resume a previous session|Select a session|Select Approval(?:\s+Mode)?|Select Permissions?|Select Personality|Select Reasoning Effort|Switch Account)\s*$|⇧←)/i;
const CODEX_PROMPT_TITLE = /^(?:Would you like to\b|Do you trust\b|Trust this folder\?|Update available\b|Question\s+\d+\/\d+)/i;
const CODEX_HISTORY_STOP = /^\s*(?:[•✗■›]|└)/;
const CODEX_BG = /\x1b\[(?:[0-9;]*;)?48;(?:2;\d+;\d+;\d+|5;\d+)/;

const strip = (l: string) => l.replace(/\s+$/, '');
/** Terminal escape sequences (`pane read --ansi`): CSI (colours, cursor), OSC (titles, links), and single ESC pairs. */
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const plain = (l: string) => l.replace(ESCAPES, '');

/**
 * A line's text that is not drawn muted: Claude Code draws its suggested next prompt dim (SGR 2),
 * and agy draws its mode placeholder in dark gray (SGR 38;5;8 / 90 / 2), while a person's typing
 * is plain. Skips extended color payloads (`38;2;r;g;b`, `48;5;n`, etc.) so their `2` is never
 * mistaken for SGR 2 (dim).
 */
function unmuted(raw: string, gray256 = false): string {
  let dim = false;
  let grayFg = false;
  let out = '';
  for (const part of raw.split(/(\x1b\[[0-9;]*m)/)) {
    const sgr = /^\x1b\[([0-9;]*)m$/.exec(part);
    if (sgr) {
      const codes = (sgr[1] || '0').split(';').map((s) => (s === '' ? 0 : Number(s)));
      for (let i = 0; i < codes.length; i += 1) {
        const c = codes[i]!;
        if (c === 38 || c === 48 || c === 58) {
          const mode = codes[i + 1];
          if (mode === 5) {
            if (gray256 && c === 38) grayFg = codes[i + 2] === 8;
            i += 2;
          } else if (mode === 2) {
            if (gray256 && c === 38) grayFg = false;
            i += 4;
          }
          continue;
        }
        if (c === 0) {
          dim = false;
          grayFg = false;
        } else if (c === 22) dim = false;
        else if (c === 2) dim = true;
        else if (gray256 && c === 90) grayFg = true;
        else if (gray256 && (c === 39 || (c >= 30 && c <= 37) || (c >= 91 && c <= 97))) grayFg = false;
      }
      continue;
    }
    if (!dim && !grayFg) out += plain(part);
  }
  return out;
}

/** Normalise the bottom `SCREEN_LINES` lines with trailing blanks removed. */
function tailLines(text: string): { raw: string[]; lines: string[] } {
  const raw = text.replace(/\r\n?/g, '\n').split('\n').slice(-SCREEN_LINES);
  const lines = raw.map((l) => strip(plain(l).replace(/\u00a0/g, ' ')));
  while (lines.length && lines[lines.length - 1] === '') {
    lines.pop();
    raw.pop();
  }
  return { raw, lines };
}

/** Whether the bottom of an agy screen shows the non-request CLI feedback survey. */
export function isFeedbackPrompt(kind: ScreenKind, text: string): boolean {
  if (kind !== 'agy') return false;
  const { lines } = tailLines(text);
  if (!lines.length) return false;
  const bottom = lines.slice(Math.max(0, lines.length - 8));
  return bottom.some((l) => AGY_FEEDBACK_Q.test(l)) || bottom.some((l) => AGY_FEEDBACK_OPTS.test(l));
}

/** The screen's verdict for any supported harness kind. */
export function readScreen(kind: ScreenKind, text: string): PaneScreen {
  if (kind === 'agy') return readAgyScreen(text);
  if (kind === 'codex') return readCodexScreen(text);
  return readClaudeScreen(text);
}

/** The screen's verdict (Claude Code). */
export function readClaudeScreen(text: string): ClaudeScreen {
  const { raw, lines } = tailLines(text);
  if (!lines.length) return { kind: 'unknown' };
  const box = findBox(lines);
  const tail = lines.slice(Math.max(0, lines.length - FOOTER_MAX - 9));
  // The spinner line sits right above the box while a turn runs (the box takes typing then, queued).
  if (tail.some((l) => CLAUDE_WORKING.test(l))) return { kind: 'working' };
  const below = box ? lines.slice(box.end + 1) : tail;
  if (below.some((l) => CLAUDE_DIALOG.some((d) => d.test(l)))) return { kind: 'dialog' };
  if (!box) return tail.some((l) => CLAUDE_DIALOG.some((d) => d.test(l))) ? { kind: 'dialog' } : { kind: 'unknown' };
  // A menu drawn between rules whose cursor line reads like the prompt (`❯ 1. Yes`) is a dialog, never the box (the safe side).
  if (CLAUDE_DIALOG[0]!.test(lines[box.start + 1] ?? '')) return { kind: 'dialog' };
  // A dialog drawn above the box (a question tool's choices) shows its cursor between the last answer and the box.
  const above = lines.slice(Math.max(0, box.start - 12), box.start);
  if (above.some((l) => CLAUDE_DIALOG[0]!.test(l))) return { kind: 'dialog' };
  // With colours (`pane read --ansi`): text drawn dim in the box is Claude Code's suggestion, not typing.
  const body = raw.slice(box.start + 1, box.end);
  if (body.some((l) => l.includes('\x1b'))) {
    const typed = boxText(body.map((l) => strip(unmuted(l, false).replace(/\u00a0/g, ' '))).map((l, i) => (i === 0 && !PROMPT.test(l) ? `❯ ${l}` : l)));
    if (typed === '' && box.text !== '') return { kind: 'idle', box: '', suggestion: box.text };
    if (typed !== '') return { kind: 'idle', box: box.text };
  }
  return CLAUDE_SUGGESTION.test(box.text) ? { kind: 'idle', box: '', suggestion: box.text } : { kind: 'idle', box: box.text };
}

/** The screen's verdict (Antigravity CLI, `agy`). */
export function readAgyScreen(text: string): PaneScreen {
  const { raw, lines } = tailLines(text);
  if (!lines.length) return { kind: 'unknown' };
  // The CLI feedback survey replaces the input box and is never a request or an empty box.
  if (isFeedbackPrompt('agy', text)) return { kind: 'unknown' };
  // Check menus and dialogs BEFORE `esc to cancel`: agy keeps `esc to cancel` in its footer while a confirmation menu is open.
  if (readAgyMenu(text) !== undefined) return { kind: 'dialog' };
  const box = findBox(lines);
  const tail = lines.slice(Math.max(0, lines.length - FOOTER_MAX - 9));
  // A start notice (`esc to dismiss`) above the box swallows typed input until dismissed.
  if (tail.some((l) => AGY_START_NOTICE.test(l))) return { kind: 'dialog' };
  // Unrecognised dialog cues (e.g., a multi-select question or novel confirmation overlay without an input box below it).
  const below = box ? lines.slice(box.end + 1) : tail;
  if (below.some((l) => AGY_NAV_FOOTER.test(l))) return { kind: 'dialog' };
  if (!box && tail.some((l) => AGY_DIALOG_FOOTER.test(l) || AGY_PROMPT_QUESTION.test(l))) return { kind: 'dialog' };
  // Working: `esc to cancel` in the footer (not a dialog, checked above) or an active spinner line right above the box.
  const footer = box ? lines.slice(box.end + 1) : lines.slice(Math.max(0, lines.length - 4));
  const aboveBox = box ? lines.slice(Math.max(0, box.start - 6), box.start) : tail;
  if (footer.some((l) => AGY_WORKING_FOOTER.test(l)) || aboveBox.some((l) => AGY_SPINNER.test(l))) return { kind: 'working' };
  if (!box) return { kind: 'unknown' };
  // With colours (`pane read --ansi`): agy draws its mode placeholder in 38;5;8 gray (or SGR 2/90), and typed text plain.
  const body = raw.slice(box.start + 1, box.end);
  if (body.some((l) => l.includes('\x1b'))) {
    const typed = boxText(body.map((l) => strip(unmuted(l, true).replace(/\u00a0/g, ' '))).map((l, i) => (i === 0 && !PROMPT.test(l) ? `> ${l}` : l)));
    if (typed === '' && box.text !== '') return { kind: 'idle', box: '', suggestion: box.text };
    if (typed !== '') return { kind: 'idle', box: box.text };
  }
  return AGY_PLACEHOLDER.test(box.text) ? { kind: 'idle', box: '', suggestion: box.text } : { kind: 'idle', box: box.text };
}

/** The screen's verdict (Codex CLI, `codex`). */
export function readCodexScreen(text: string): PaneScreen {
  const { raw, lines } = tailLines(text);
  if (!lines.length) return { kind: 'unknown' };
  // Recognised confirmation/question menus take precedence over everything else.
  if (readCodexMenu(text) !== undefined) return { kind: 'dialog' };
  const tail = lines.slice(Math.max(0, lines.length - FOOTER_MAX - 9));
  // Local TUI pickers and overlays (`Ctrl+T` transcript pager, `⇧←` async question pane, `/model`, `/resume`, checkboxes)
  // are never cards and never idle boxes: refuse typing (`dialog`).
  if (tail.some((l) => CODEX_OVERLAY.test(l) || CHECKBOX.test(l.trim()))) return { kind: 'dialog' };
  // Codex keeps its `› ` input box visible while a turn runs; the working spinner (`• ... (Xs • esc to interrupt)`) or
  // `tab to queue` sits in the bottom lines.
  if (tail.some((l) => CODEX_WORKING.test(l))) return { kind: 'working' };
  const box = findCodexBox(raw, lines);
  const footer = box ? lines.slice(box.end) : tail;
  if (footer.some((l) => CODEX_DIALOG_FOOTER.test(l))) return { kind: 'dialog' };
  if (!box) {
    if (tail.some((l) => CODEX_DIALOG_FOOTER.test(l) || CODEX_PROMPT_TITLE.test(l))) return { kind: 'dialog' };
    return { kind: 'unknown' };
  }
  // With colours (`pane read --ansi`): Codex draws its placeholder dim (SGR 2), while typed text and `[Pasted Content N chars]` are plain/coloured.
  const bodyRaw = raw.slice(box.start, box.end);
  if (bodyRaw.some((l) => l.includes('\x1b'))) {
    const typed = codexBoxText(
      bodyRaw
        .map((l) => strip(unmuted(l, false).replace(/\u00a0/g, ' ')))
        .map((l, i) => (i === 0 && !CODEX_PROMPT.test(l) ? `› ${l}` : l)),
    );
    if (typed === '' && box.text !== '') return { kind: 'idle', box: '', suggestion: box.text };
    if (typed !== '') return { kind: 'idle', box: box.text };
  }
  return CODEX_PLACEHOLDER.test(box.text) ? { kind: 'idle', box: '', suggestion: box.text } : { kind: 'idle', box: box.text };
}

/** Codex's bottom-most `› ` (or `> `) input box with its status/shortcut footer below (`end` is the first footer line). */
function findCodexBox(raw: string[], lines: string[]): { start: number; end: number; text: string } | undefined {
  for (let start = lines.length - 2; start >= Math.max(0, lines.length - 1 - FOOTER_MAX - 1); start -= 1) {
    const l = lines[start]!;
    if (!CODEX_PROMPT.test(l) || CODEX_MENU_LINE.test(l)) continue;
    const shaded = CODEX_BG.test(raw[start]!);
    let end = -1;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (shaded && CODEX_BG.test(raw[i]!)) continue;
      if (CODEX_STATUS.test(lines[i]!) || CODEX_FOOTER.test(lines[i]!)) {
        end = i;
        break;
      }
    }
    if (end < 0) continue;
    // Footer below the box is 1–4 status/shortcut lines; reject overlays or dialog footers beneath it.
    const footerLines = lines.slice(end).filter((x) => x.trim() !== '');
    if (footerLines.length > 4) continue;
    if (footerLines.some((x) => CODEX_DIALOG_FOOTER.test(x) || CODEX_OVERLAY.test(x))) return undefined;
    // Continuation lines between `start + 1` and `end`: when the composer row is shaded, every non-blank
    // continuation line must also be shaded (rejecting unshaded popup/shortcut overlays below an empty composer);
    // without ANSI shading, continuation lines must be blank or indented.
    const badCont = lines
      .slice(start + 1, end)
      .some((x, idx) => x.trim() !== '' && (shaded ? !CODEX_BG.test(raw[start + 1 + idx]!) : !/^\s{2,}/.test(x)));
    if (badCont) continue;
    return { start, end, text: codexBoxText(lines.slice(start, end)) };
  }
  return undefined;
}

function codexBoxText(body: string[]): string {
  const first = body[0]!.replace(CODEX_PROMPT, '');
  return [first, ...body.slice(1)].map((l) => l.trim()).join('\n').trim();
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
/** The collapsed form Codex shows for a long paste (`[Pasted Content N chars]`). */
const COLLAPSED_CODEX = /^\[Pasted Content (\d+) chars?\]$/i;

/** The box shows a collapsed paste (`[Pasted text #N +M lines]` or `[Pasted Content N chars]`). */
export const isCollapsed = (box: string): boolean => {
  const b = box.trim();
  return COLLAPSED.test(b) || COLLAPSED_CODEX.test(b);
};

/** Whitespace never decides (the box wraps at the terminal's width): compared without it. */
const squash = (s: string) => s.replace(/\s+/g, '');

/**
 * The box holds exactly `text` and nothing else (§5.3 step 5): the same characters (whitespace, and
 * where the box wrapped, aside), or a collapsed placeholder for a paste of that many lines/chars.
 */
export function boxHolds(box: string, text: string): boolean {
  const b = box.trim();
  const m = COLLAPSED.exec(b);
  if (m) {
    const lines = text.split('\n').length;
    return m[1] === undefined ? lines === 1 && text.length > 200 : lines > 1 && (Number(m[1]) === lines - 1 || Number(m[1]) === lines);
  }
  const mc = COLLAPSED_CODEX.exec(b);
  if (mc) {
    const chars = Number(mc[1]);
    return chars > 0 && (chars === text.length || chars === [...text].length);
  }
  return squash(b) === squash(text) && squash(text) !== '';
}

// ---- menus as cards (docs/design/observe-only §6, increment 5) ----

/** What an option of a permission menu does: the decision it is (`allow_once` Yes, `allow_session` Yes and don't ask again, `deny` No). */
export type MenuRole = 'allow_once' | 'allow_session' | 'deny';

/**
 * Why an option is left to the terminal (never pressed from a card): `persists` a "don't ask again"
 * that the harness keeps beyond its session, `free_text` a choice that opens its own text field
 * (`Type something.`, `Write-in...`, `No, and tell ...`), `mode` a choice that changes its
 * permission mode.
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

export interface PaneMenu {
  /** `permission`: a tool's Yes / don't ask again / No; `question`: any other choice menu. */
  kind: 'permission' | 'question';
  /** A permission menu's subject: `file` an edit, create or delete, `tool` a command, read or other tool. */
  target?: 'file' | 'tool';
  /** True when this menu is the harness's startup folder-trust confirmation. */
  trust?: boolean;
  /** How `deny` is pressed: `'escape'` (default, Claude Code / agy `esc Skip`) or `'option'` (navigate to the explicit `deny` option + Enter). */
  denyKey?: 'escape' | 'option';
  /** Elevated privilege risk (e.g. administrator elevation or sandbox bypass). */
  elevated?: boolean;
  header?: string;
  title: string;
  /** What it asks about (the command, the file and its change), as shown. */
  preview?: string;
  options: MenuOption[];
  /** The option the cursor is on (1-based). */
  cursor: number;
  fp: string;
}

export type ClaudeMenu = PaneMenu;

const CLAUDE_OPTION = /^(\s*)(❯\s*)?(\d)[.)]\s+(\S.*?)\s*$/;
const AGY_OPTION = /^(\s*)([>❯]\s*)?(\d)[.)]\s+(\S.*?)\s*$/;
const CODEX_OPTION = /^(\s*)([›>❯]\s*)?(\d)[.)]\s+(\S.*?)\s*$/;
const BORDER = /^\s*[╭╰][─╌]+[╮╯]\s*$/;
const FOOTER = /\? for shortcuts/;
const CHECKBOX = /^(\[[ xX✓✔]?\]|[☐☑☒◯◉●○])\s/;
const ALLOW_ONCE = /^yes(, proceed)?\.?$/i;
const ALLOW_SESSION = /^yes, (and )?((don'?t|do not) ask again|always allow|allow all\b.*\bduring this session)/i;
/** A "don't ask again" that ends with the session (Claude edit menu's "during this session", Codex's "for this session", agy's "in this conversation"). */
const SESSION_ONLY = /\b(?:during|for|in) this (?:session|conversation)\b/i;
/** A question's option that opens the harness's own text field. */
const FREE_TEXT = /^(?:type something|type here|other \(type|write-in\b)/i;
/** A choice that changes the permission mode. */
const MODE = /\b(auto-accept|accept edits|bypass permissions|dangerously|don'?t ask again|auto mode)\b/i;
/** A permission menu's other "Yes, and …" (switch to auto mode): shown, left to the terminal. */
const YES_AND = /^yes, (?:and\b|use auto mode\b)/i;
const DENY = /^no\b/i;
const CLAUDE_FILE = /\b(make this edit|edit|create|write|overwrite)\b/i;

/** Folder-trust cues (Claude Code, agy, and Codex). */
const TRUST_QUESTION = /\b(?:do you trust\b|trust this folder\b|quick safety check:.*trust)/i;
const TRUST_YES = /^(?:yes,?\s*(?:i trust this folder|proceed|continue)|trust and continue)\b/i;
const TRUST_NO = /^(?:no,?\s*(?:exit|quit|don'?t trust)|back to agent command center)\b/i;

/** Codex permission and question option classification. */
const CODEX_FREE_TEXT = /^(?:none of the above|type something\b|type here\b|type your own\b|other \(type|write-in\b|yes,\s*and tell\b)/i;
const CODEX_ALWAYS_DENY = /^no,\s*(?:and\s+)?(?:always deny|never allow)\b/i;
const CODEX_ALLOW_SESSION = /^yes,\s*(?:and\s+)?(?:(?:don'?t|do not) ask again|allow\b.*\b(?:for|during|in) this (?:session|conversation)|always allow|allow all)\b/i;
const CODEX_PERSIST_CUE = /\b(?:always|permanently|all future|remember|don'?t ask|do not ask|for this (?:project|directory|workspace)|for these files|for commands that)\b/i;
const CODEX_MODE = /\b(?:auto-accept|accept edits|bypass permissions|dangerously|don'?t ask again|auto mode|full[- ]access|danger-full-access|workspace-write|never ask|yolo)\b/i;
const CODEX_ALLOW_ONCE = /^yes(?:,\s*(?:proceed|allow(?:\s+(?:once|this time))?|grant(?:\s+(?:once|this time))?|approve(?:\s+(?:once|this time))?|run(?:\s+(?:once|this time))?|continue))?\.?$/i;
const CODEX_FILE = /\b(?:make the following edits|make this edit|edit|create|write|overwrite|patch)\b/i;
const CODEX_ELEVATED = /\bgrant these permissions\b/i;

/** agy permission option classification. */
const AGY_FREE_TEXT = /^(?:write-in\b|type something\b|type here\b|other \(type|no,\s*and tell\b|yes,\s*and tell\b)/i;
const AGY_ALWAYS_DENY = /^no,\s*and always deny\b/i;
const AGY_ALLOW_ALWAYS = /^yes,\s*(?:and\s+)?(?:always allow|always grant|(?:don'?t|do not) ask again|allow all)\b/i;
const AGY_PERSIST_CUE = /\b(?:always|permanently|all future|don'?t ask|do not ask)\b/i;
const AGY_ALLOW_ONCE = /^yes(?:,\s*(?:proceed|approve|elevate|allow\b|accept\b|grant permission\b|run\b).*)?\.?$/i;
const AGY_DENY = /^no(?:,\s*(?:deny\b|reject\b|cancel\b).*)?\.?$/i;
const AGY_WRITE_FILE = /\b(?:create file|creation of this file|edit file|make this edit|this file edit|delete file|write|overwrite)\b/i;
const AGY_ELEVATED = /\b(?:administrator elevation|sandbox bypass)\b/i;

/** One screen line without the rounded box's sides. */
const inner = (l: string): string => SIDE.exec(l)?.[1]?.replace(/\s+$/, '') ?? l;

function menuFingerprint(kind: PaneMenu['kind'], header: string | undefined, title: string, preview: string | undefined, options: readonly MenuOption[]): string {
  return createHash('sha256')
    .update(JSON.stringify([kind, header ?? '', title, preview ?? '', options.map((o) => [o.n, o.label, o.description ?? ''])]))
    .digest('hex')
    .slice(0, 16);
}

/** The menu at the bottom of the screen for `kind`, when there surely is one; else undefined. */
export function readMenu(kind: ScreenKind, text: string): PaneMenu | undefined {
  if (kind === 'agy') return readAgyMenu(text);
  if (kind === 'codex') return readCodexMenu(text);
  return readClaudeMenu(text);
}

/** The menu at the bottom of a Claude Code screen, when there surely is one; else undefined. */
export function readClaudeMenu(text: string): ClaudeMenu | undefined {
  const { lines: raw } = tailLines(text);
  const lines = raw.map(inner);
  const numbered = readClaudeNumberedMenu(raw, lines);
  if (numbered) return numbered;
  return readUnnumberedMenu(raw, lines, 'claude-code');
}

function readClaudeNumberedMenu(raw: string[], lines: string[]): ClaudeMenu | undefined {
  // The last option: near the bottom.
  let last = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 1 - 16); i -= 1) {
    if (CLAUDE_OPTION.test(lines[i]!)) {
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
    const m = CLAUDE_OPTION.exec(l);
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
  if (below.some((l, j) => RULE.test(raw[last + 1 + j]!) || PROMPT.test(l) || FOOTER.test(l) || CLAUDE_WORKING.test(l))) return undefined;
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
  if (lines.slice(t).some((l) => CLAUDE_WORKING.test(l))) return undefined;
  const header = body[0] || undefined;
  const preview = body.slice(1).join('\n').replace(/\n{3,}/g, '\n\n').trim() || undefined;
  const options: MenuOption[] = opts.map((o) => ({ n: o.n, label: o.label, ...(o.desc.length ? { description: o.desc.join(' ') } : {}) }));
  const cursor = opts.find((o) => o.cursor)!.n;
  const trust = isTrustContent(header, title, preview, options);
  // A permission menu: exactly one plain Yes, at most one "don't ask again", exactly one No, nothing else.
  const roleOf = (label: string): MenuRole | undefined => {
    const l = label.replace(/\s*\((esc|shift\+tab|tab)\)\s*$/i, '').trim();
    return ALLOW_ONCE.test(l) ? 'allow_once' : ALLOW_SESSION.test(l) ? 'allow_session' : DENY.test(l) ? 'deny' : undefined;
  };
  const roles = options.map((o) => roleOf(o.label));
  const count = (r: MenuRole) => roles.filter((x) => x === r).length;
  const other = (i: number) => roles[i] === undefined && YES_AND.test(options[i]!.label) && MODE.test(options[i]!.label);
  const permission = !trust && roles.every((r, i) => r !== undefined || other(i)) && count('allow_once') === 1 && count('allow_session') <= 1 && count('deny') === 1;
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
  const target = permission ? (CLAUDE_FILE.test(title) || CLAUDE_FILE.test(header ?? '') ? 'file' : 'tool') : undefined;
  const fp = menuFingerprint(kind, header, title, preview, options);
  return { kind, ...(target ? { target } : {}), ...(trust ? { trust: true } : {}), ...(header ? { header } : {}), title, ...(preview ? { preview } : {}), options, cursor, fp };
}

/** The menu at the bottom of an Antigravity CLI (`agy`) screen, when there surely is one; else undefined. */
export function readAgyMenu(text: string): PaneMenu | undefined {
  if (isFeedbackPrompt('agy', text)) return undefined;
  const { lines: raw } = tailLines(text);
  if (!raw.length) return undefined;
  const lines = raw.map(inner);
  const numbered = readAgyNumberedMenu(raw, lines);
  if (numbered) return numbered;
  return readUnnumberedMenu(raw, lines, 'agy');
}

function readAgyNumberedMenu(raw: string[], lines: string[]): PaneMenu | undefined {
  let last = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 1 - 16); i -= 1) {
    if (AGY_OPTION.test(lines[i]!)) {
      last = i;
      break;
    }
  }
  if (last < 0) return undefined;
  const found: { i: number; n: number; label: string; cursor: boolean; glyph?: string; col: number; desc: string[] }[] = [];
  let pending: string[] = [];
  let blanks = 0;
  for (let i = last; i >= 0; i -= 1) {
    const l = lines[i]!;
    const m = AGY_OPTION.exec(l);
    if (m) {
      const n = Number(m[3]);
      const want = found.length ? found[found.length - 1]!.n - 1 : n;
      if (n !== want) return undefined;
      found.push({
        i,
        n,
        label: m[4]!,
        cursor: m[2] !== undefined,
        ...(m[2] ? { glyph: m[2].trim() } : {}),
        col: l.length - l.trimStart().length + (m[2]?.length ?? 0) + 3,
        desc: pending.reverse(),
      });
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
    if (!found.length || l.length - l.trimStart().length < 3) return undefined;
    pending.push(l.trim());
  }
  if (!found.length || found[found.length - 1]!.n !== 1) return undefined;
  const opts = found.reverse();
  if (opts.length < 2 || opts.length > 9) return undefined;
  const cursors = opts.filter((o) => o.cursor);
  if (cursors.length !== 1) return undefined;
  if (opts.some((o) => CHECKBOX.test(o.label))) return undefined;

  // Below the last option: description, then at most 4 footer lines; never an input box or `? for shortcuts`.
  const lastCol = opts[opts.length - 1]!.col;
  const below = lines.slice(last + 1);
  let k = 0;
  const lastDesc: string[] = [];
  while (k < below.length && below[k]!.trim() !== '' && below[k]!.length - below[k]!.trimStart().length >= lastCol - 1 && !BORDER.test(raw[last + 1 + k]!) && !AGY_DIALOG_FOOTER.test(below[k]!)) {
    lastDesc.push(below[k++]!.trim());
  }
  const rest = below.slice(k).filter((l, j) => l.trim() !== '' && !BORDER.test(raw[last + 1 + k + j]!));
  if (rest.length > 4) return undefined;
  if (below.some((l, j) => RULE.test(raw[last + 1 + j]!) || PROMPT.test(l) || FOOTER.test(l))) return undefined;
  opts[opts.length - 1]!.desc = lastDesc;

  // Find the question line above option 1.
  let t = opts[0]!.i - 1;
  while (t >= 0 && lines[t]!.trim() === '') t -= 1;
  if (t < 0 || RULE.test(raw[t]!) || BORDER.test(raw[t]!)) return undefined;
  const title = lines[t]!.trim();

  // Collect preview lines up to the horizontal rule; in agy the header (`File access`, `Create file`, `Question`) sits right above that rule.
  const body: string[] = [];
  let ruleAt = -1;
  for (let i = t - 1; i >= Math.max(0, t - 18); i -= 1) {
    if (RULE.test(raw[i]!) || BORDER.test(raw[i]!)) {
      ruleAt = i;
      break;
    }
    body.unshift(lines[i]!.trim());
  }
  while (body.length && body[0] === '') body.shift();
  while (body.length && body[body.length - 1] === '') body.pop();

  let header: string | undefined;
  let preview: string | undefined;
  if (ruleAt > 0) {
    let h = ruleAt - 1;
    while (h >= Math.max(0, ruleAt - 2) && lines[h]!.trim() === '') h -= 1;
    const candidate = h >= 0 ? lines[h]!.trim() : '';
    if (candidate && candidate.length <= 60 && !/^[●○▸>…?│─]/.test(candidate) && !RULE.test(raw[h]!)) {
      header = candidate;
      preview = body.join('\n').replace(/\n{3,}/g, '\n\n').trim() || undefined;
    }
  }
  if (header === undefined) {
    header = body[0] || undefined;
    preview = body.slice(1).join('\n').replace(/\n{3,}/g, '\n\n').trim() || undefined;
  }

  // ASCII `>` cursor is also Markdown blockquote syntax: require a dialog footer or a recognised agy prompt question.
  const hasFooter = rest.some((l) => AGY_DIALOG_FOOTER.test(l));
  const hasPromptCue = AGY_PROMPT_QUESTION.test(title) || AGY_PROMPT_QUESTION.test(header ?? '') || (header !== undefined && ruleAt > 0 && title.endsWith('?'));
  if (cursors[0]!.glyph === '>' && !hasFooter && !hasPromptCue) return undefined;

  const options: MenuOption[] = opts.map((o) => ({ n: o.n, label: o.label, ...(o.desc.length ? { description: o.desc.join(' ') } : {}) }));
  const cursor = cursors[0]!.n;
  const trust = isTrustContent(header, title, preview, options);

  // Classify agy permission options.
  type AgyClass = { role?: MenuRole; held?: MenuHeld };
  const classify = (label: string): AgyClass => {
    const l = label.replace(/\s*\((esc|shift\+tab|tab)\)\s*$/i, '').trim();
    if (AGY_FREE_TEXT.test(l)) return { held: 'free_text' };
    if (AGY_ALWAYS_DENY.test(l)) return { held: 'persists' };
    if (AGY_ALLOW_ALWAYS.test(l)) return SESSION_ONLY.test(l) ? { role: 'allow_session' } : { role: 'allow_session', held: 'persists' };
    if (AGY_PERSIST_CUE.test(l)) return SESSION_ONLY.test(l) ? { role: 'allow_session' } : { held: 'persists' };
    if (MODE.test(l)) return { held: 'mode' };
    if (AGY_ALLOW_ONCE.test(l)) return { role: 'allow_once' };
    if (AGY_DENY.test(l)) return { role: 'deny' };
    return {};
  };
  const classes = options.map((o) => classify(o.label));
  const activeCount = (r: MenuRole) => classes.filter((c) => c.role === r && !c.held).length;
  const permission = !trust && classes.every((c) => c.role !== undefined || c.held !== undefined) && activeCount('allow_once') === 1 && activeCount('allow_session') <= 1 && activeCount('deny') === 1;
  const hasEscSkip = rest.some((l) => /\besc\s+Skip\b/i.test(l));
  const explicitDenyFallback = !permission && !trust && !hasEscSkip && activeCount('deny') === 1;

  if (permission) {
    options.forEach((o, i) => {
      const c = classes[i]!;
      if (c.role) o.role = c.role;
      if (c.held) o.held = c.held;
    });
  } else {
    options.forEach((o, i) => {
      const c = classes[i]!;
      if (c.held) o.held = c.held;
      if (trust && TRUST_NO.test(o.label)) o.role = 'deny';
      else if (explicitDenyFallback && c.role === 'deny') o.role = 'deny';
    });
  }

  const kind = permission ? 'permission' : 'question';
  const subject = [header ?? '', title].join('\n');
  const target = permission ? (AGY_WRITE_FILE.test(subject) ? 'file' : 'tool') : undefined;
  const elevated = permission && AGY_ELEVATED.test(subject) ? true : undefined;
  const denyKey: 'escape' | 'option' = permission || trust || explicitDenyFallback ? 'option' : 'escape';
  const fp = menuFingerprint(kind, header, title, preview, options);
  return {
    kind,
    ...(target ? { target } : {}),
    ...(trust ? { trust: true } : {}),
    ...(elevated ? { elevated: true } : {}),
    denyKey,
    ...(header ? { header } : {}),
    title,
    ...(preview ? { preview } : {}),
    options,
    cursor,
    fp,
  };
}

/** The menu at the bottom of a Codex CLI (`codex`) screen, when there surely is one; else undefined. */
export function readCodexMenu(text: string): PaneMenu | undefined {
  const { lines: raw } = tailLines(text);
  if (!raw.length) return undefined;
  const lines = raw.map(inner);

  let last = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 1 - 16); i -= 1) {
    if (CODEX_OPTION.test(lines[i]!)) {
      last = i;
      break;
    }
  }
  if (last < 0) return undefined;

  const found: { i: number; n: number; label: string; cursor: boolean; glyph?: string; col: number; desc: string[] }[] = [];
  let pending: string[] = [];
  let blanks = 0;
  for (let i = last; i >= 0; i -= 1) {
    const l = lines[i]!;
    const m = CODEX_OPTION.exec(l);
    if (m) {
      const n = Number(m[3]);
      const want = found.length ? found[found.length - 1]!.n - 1 : n;
      if (n !== want) return undefined;
      found.push({
        i,
        n,
        label: m[4]!,
        cursor: m[2] !== undefined,
        ...(m[2] ? { glyph: m[2].trim() } : {}),
        col: l.length - l.trimStart().length + (m[2]?.length ?? 0) + 3,
        desc: pending.reverse(),
      });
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
    if (!found.length || l.length - l.trimStart().length < 3) return undefined;
    pending.push(l.trim());
  }
  if (!found.length || found[found.length - 1]!.n !== 1) return undefined;
  const opts = found.reverse();
  if (opts.length < 2 || opts.length > 9) return undefined;
  const cursors = opts.filter((o) => o.cursor);
  if (cursors.length !== 1) return undefined;
  if (opts.some((o) => CHECKBOX.test(o.label))) return undefined;

  // Below the last option: description, then at most 4 footer lines; never an input box, status footer, or working cue.
  const lastCol = opts[opts.length - 1]!.col;
  const below = lines.slice(last + 1);
  let k = 0;
  const lastDesc: string[] = [];
  while (
    k < below.length &&
    below[k]!.trim() !== '' &&
    below[k]!.length - below[k]!.trimStart().length >= lastCol - 1 &&
    !BORDER.test(raw[last + 1 + k]!) &&
    !CODEX_DIALOG_FOOTER.test(below[k]!)
  ) {
    lastDesc.push(below[k++]!.trim());
  }
  const rest = below.slice(k).filter((l, j) => l.trim() !== '' && !BORDER.test(raw[last + 1 + k + j]!));
  if (rest.length > 4) return undefined;
  if (below.some((l, j) => RULE.test(raw[last + 1 + j]!) || CODEX_PROMPT.test(l) || FOOTER.test(l) || CODEX_WORKING.test(l) || CODEX_STATUS.test(l))) return undefined;
  opts[opts.length - 1]!.desc = lastDesc;

  // Collect lines above option 1 up to a rule, border, or transcript bullet (`•`, `✗`, `■`, `›`, `└`).
  const above: string[] = [];
  for (let i = opts[0]!.i - 1; i >= Math.max(0, opts[0]!.i - 18); i -= 1) {
    if (RULE.test(raw[i]!) || BORDER.test(raw[i]!) || CODEX_HISTORY_STOP.test(lines[i]!)) break;
    above.unshift(lines[i]!.trim());
  }
  while (above.length && above[0] === '') above.shift();
  while (above.length && above[above.length - 1] === '') above.pop();
  if (!above.length) return undefined;

  // Locate the prompt title (`Would you like to ...?`, `Trust this folder?`, `Do you trust ...?`, `Update available`, `Question N/M`).
  let header: string | undefined;
  let title: string;
  let preview: string | undefined;
  const promptIdx = above.findIndex((l) => CODEX_PROMPT_TITLE.test(l));
  if (promptIdx >= 0) {
    const matched = above[promptIdx]!;
    const before = above.slice(0, promptIdx).filter((l) => l !== '');
    const after = above.slice(promptIdx + 1).filter((l) => l !== '');
    if (/^Question\s+\d+\/\d+/i.test(matched) && after.length > 0) {
      header = matched;
      title = after[0]!;
      preview = [...before, ...after.slice(1)].join('\n').trim() || undefined;
    } else if (/^Trust this folder\?\s+\S/i.test(matched)) {
      const splitAt = matched.indexOf('?') + 1;
      title = matched.slice(0, splitAt).trim();
      const tailText = matched.slice(splitAt).trim();
      header = before[0] || undefined;
      preview = [...before.slice(1), tailText, ...after].filter(Boolean).join('\n').trim() || undefined;
    } else {
      title = matched;
      header = before[0] || undefined;
      preview = [...before.slice(1), ...after].join('\n').trim() || undefined;
    }
  } else {
    let qIdx = above.length - 1;
    for (let i = above.length - 1; i >= 0; i -= 1) {
      if (above[i]!.includes('?')) {
        qIdx = i;
        break;
      }
    }
    title = above[qIdx]!;
    const before = above.slice(0, qIdx).filter((l) => l !== '');
    const after = above.slice(qIdx + 1).filter((l) => l !== '');
    header = before[0] || undefined;
    preview = [...before.slice(1), ...after].join('\n').trim() || undefined;
  }

  // Local TUI pickers (`/model`, `/resume`, `/approvals`, etc.) and transcript overlays belong to the person in the terminal,
  // never cards or remote Esc targets (OV-5). `readCodexScreen` still classifies them as `dialog` so OV-4 never types into them.
  if (above.some((l) => CODEX_PICKER_TITLE.test(l) || CODEX_OVERLAY.test(l)) || rest.some((l) => CODEX_OVERLAY.test(l))) return undefined;

  // Require a Codex dialog footer or a recognised Codex prompt cue for every cursor glyph (never match scrollback numbered lists).
  const hasFooter = rest.some((l) => CODEX_DIALOG_FOOTER.test(l));
  const hasPromptCue = promptIdx >= 0 || CODEX_PROMPT_TITLE.test(title) || CODEX_PROMPT_TITLE.test(header ?? '');
  if (!hasFooter && !hasPromptCue) return undefined;

  const options: MenuOption[] = opts.map((o) => ({ n: o.n, label: o.label, ...(o.desc.length ? { description: o.desc.join(' ') } : {}) }));
  const cursor = cursors[0]!.n;
  const trust = isTrustContent(header, title, preview, options);

  type CodexClass = { role?: MenuRole; held?: MenuHeld };
  const classify = (label: string): CodexClass => {
    const l = label.replace(/\s*\((?:y|p|a|n|esc|shift\+tab|tab)\)\s*$/i, '').trim();
    if (CODEX_FREE_TEXT.test(l)) return { held: 'free_text' };
    if (CODEX_ALWAYS_DENY.test(l)) return { held: 'persists' };
    if (CODEX_ALLOW_SESSION.test(l)) return SESSION_ONLY.test(l) ? { role: 'allow_session' } : { role: 'allow_session', held: 'persists' };
    if (CODEX_PERSIST_CUE.test(l)) return SESSION_ONLY.test(l) ? { role: 'allow_session' } : { held: 'persists' };
    if (CODEX_MODE.test(l)) return { held: 'mode' };
    if (CODEX_ALLOW_ONCE.test(l)) return { role: 'allow_once' };
    if (DENY.test(l)) return { role: 'deny' };
    return {};
  };
  const classes = options.map((o) => classify(o.label));
  const activeCount = (r: MenuRole) => classes.filter((c) => c.role === r && !c.held).length;
  const permission =
    !trust &&
    classes.every((c) => c.role !== undefined || c.held !== undefined) &&
    activeCount('allow_once') === 1 &&
    activeCount('allow_session') <= 1 &&
    activeCount('deny') === 1;

  if (permission) {
    options.forEach((o, i) => {
      const c = classes[i]!;
      if (c.role) o.role = c.role;
      if (c.held) o.held = c.held;
    });
  } else {
    options.forEach((o, i) => {
      const c = classes[i]!;
      if (c.held) o.held = c.held;
      if (trust && TRUST_NO.test(o.label)) o.role = 'deny';
    });
  }

  const kind = permission ? 'permission' : 'question';
  const subject = [header ?? '', title].join('\n');
  const target = permission ? (CODEX_FILE.test(subject) ? 'file' : 'tool') : undefined;
  const elevated = permission && CODEX_ELEVATED.test(subject) ? true : undefined;
  const hasEsc = rest.some((l) => /\besc\b/i.test(l)) || options.some((o) => /\(esc\)\s*$/i.test(o.label));
  const denyKey: 'escape' | 'option' = trust ? 'option' : permission && !hasEsc ? 'option' : 'escape';
  const fp = menuFingerprint(kind, header, title, preview, options);
  return {
    kind,
    ...(target ? { target } : {}),
    ...(trust ? { trust: true } : {}),
    ...(elevated ? { elevated: true } : {}),
    denyKey,
    ...(header ? { header } : {}),
    title,
    ...(preview ? { preview } : {}),
    options,
    cursor,
    fp,
  };
}

/**
 * Unnumbered arrow-key list (agy's folder-trust prompt: `> Yes, I trust this folder` / `  No, exit`
 * under `↑/↓ Navigate · enter Confirm`, or Claude Code's unnumbered trust prompt under `Enter to confirm`).
 * Only read when a navigation/confirm footer sits at the bottom and no input box sits below.
 */
function readUnnumberedMenu(raw: string[], lines: string[], kind: ScreenKind): PaneMenu | undefined {
  const bottom = lines.slice(Math.max(0, lines.length - 5));
  const hasNav = kind === 'agy' ? bottom.some((l) => AGY_CONFIRM_FOOTER.test(l)) : bottom.some((l) => /\benter to confirm\b/i.test(l));
  if (!hasNav) return undefined;
  const footerStart = lines.findLastIndex((l) => (kind === 'agy' ? AGY_CONFIRM_FOOTER.test(l) : /\benter to confirm\b/i.test(l)));
  if (footerStart <= 0) return undefined;
  // Never match if an input box or `? for shortcuts` sits near the bottom.
  if (lines.slice(Math.max(0, footerStart - 2)).some((l) => FOOTER.test(l))) return undefined;

  const cursorRe = kind === 'agy' ? /^(\s*)([>❯])\s+(\S.*?)\s*$/ : /^(\s*)(❯)\s+(\S.*?)\s*$/;
  let cur = -1;
  let indent = 0;
  for (let i = footerStart - 1; i >= Math.max(0, footerStart - 16); i -= 1) {
    const m = cursorRe.exec(lines[i]!);
    if (m) {
      if (CHECKBOX.test(m[3]!)) return undefined;
      cur = i;
      indent = m[1]!.length + 2;
      break;
    }
  }
  if (cur < 0) return undefined;
  const isSibling = (l: string): boolean => {
    if (l.trim() === '' || RULE.test(l) || BORDER.test(l)) return false;
    if (AGY_DIALOG_FOOTER.test(l) || /\benter to confirm\b/i.test(l)) return false;
    const lead = l.length - l.trimStart().length;
    return lead === indent && !CHECKBOX.test(l.trim());
  };
  let first = cur;
  let last = cur;
  while (first - 1 >= 0 && isSibling(lines[first - 1]!)) first -= 1;
  while (last + 1 < footerStart && isSibling(lines[last + 1]!)) last += 1;
  if (last - first + 1 < 2 || last - first + 1 > 9) return undefined;
  // Nothing below `last` before the footer except blanks.
  for (let i = last + 1; i < footerStart; i += 1) if (lines[i]!.trim() !== '') return undefined;

  const options: MenuOption[] = [];
  for (let i = first; i <= last; i += 1) {
    const label = i === cur ? lines[i]!.replace(cursorRe, '$3').trim() : lines[i]!.trim();
    options.push({ n: i - first + 1, label });
  }
  const cursor = cur - first + 1;

  // Collect lines above `first` up to the previous rule (or at most 14 lines).
  const above: string[] = [];
  for (let i = first - 1; i >= Math.max(0, first - 14); i -= 1) {
    if (RULE.test(raw[i]!) || BORDER.test(raw[i]!)) break;
    above.unshift(lines[i]!.trim());
  }
  while (above.length && above[0] === '') above.shift();
  while (above.length && above[above.length - 1] === '') above.pop();
  if (!above.length) return undefined;
  // Prefer the last line containing `?` as the question title; the rest form header + preview.
  let qIdx = above.length - 1;
  for (let i = above.length - 1; i >= 0; i -= 1) {
    if (above[i]!.includes('?')) {
      qIdx = i;
      break;
    }
  }
  const title = above[qIdx]!;
  const others = [...above.slice(0, qIdx), ...above.slice(qIdx + 1)].filter((l) => l !== '');
  const header = others[0] || undefined;
  const preview = others.slice(1).join('\n').trim() || undefined;
  const trust = isTrustContent(header, title, preview, options);
  options.forEach((o) => {
    if (FREE_TEXT.test(o.label) || (kind === 'agy' && AGY_FREE_TEXT.test(o.label))) o.held = 'free_text';
    else if (kind === 'agy' && (AGY_ALWAYS_DENY.test(o.label) || ((AGY_ALLOW_ALWAYS.test(o.label) || AGY_PERSIST_CUE.test(o.label)) && !SESSION_ONLY.test(o.label)))) o.held = 'persists';
    else if (MODE.test(o.label)) o.held = 'mode';
    if (trust && TRUST_NO.test(o.label)) o.role = 'deny';
  });
  const denyKey: 'escape' | 'option' = kind === 'agy' && trust ? 'option' : 'escape';
  const fp = menuFingerprint('question', header, title, preview, options);
  return { kind: 'question', ...(trust ? { trust: true } : {}), denyKey, ...(header ? { header } : {}), title, ...(preview ? { preview } : {}), options, cursor, fp };
}

function isTrustContent(header: string | undefined, title: string, preview: string | undefined, options: readonly MenuOption[]): boolean {
  const joined = [header ?? '', title, preview ?? ''].join('\n');
  const hasYes = options.some((o) => TRUST_YES.test(o.label));
  const hasNo = options.some((o) => TRUST_NO.test(o.label));
  return hasYes && hasNo && TRUST_QUESTION.test(joined);
}

/**
 * Folder-trust confirmation at launch (`origin: "pane"`): recognised strictly by its trust question
 * and explicit `Yes, I trust this folder` / `Yes, proceed` + `No, exit` options (never any other
 * prompt). Returns the menu and the 1-based option index that trusts the folder.
 */
export function readTrustMenu(kind: ScreenKind, text: string): { menu: PaneMenu; acceptOption: number } | undefined {
  const menu = readMenu(kind, text);
  if (!menu?.trust) return undefined;
  const yes = menu.options.find((o) => TRUST_YES.test(o.label) && !o.held);
  if (!yes) return undefined;
  return { menu, acceptOption: yes.n };
}

/**
 * Bounded plain lines of an unrecognised prompt at the bottom of the screen, for the choiceless
 * "waiting in the terminal" request when a screen looks like a prompt (`dialog` or herdr `blocked`)
 * but `readMenu` does not recognise it. Never returns the feedback survey or an empty string.
 */
export function extractUnrecognizedPrompt(kind: ScreenKind, text: string): string | undefined {
  if (isFeedbackPrompt(kind, text)) return undefined;
  const { raw, lines } = tailLines(text);
  if (!lines.length) return undefined;
  // Take from the highest opening border/rule in the bottom 24 lines (skipping closing borders at the bottom).
  let start = Math.max(0, lines.length - 16);
  let foundRule = false;
  const floor = Math.max(0, lines.length - 24);
  for (let i = floor; i < lines.length; i += 1) {
    const l = raw[i]!;
    if (RULE.test(l) || (/^\s*[╭┌]/.test(l) && BORDER.test(l))) {
      // Only take a rule/opening border that has non-empty prompt content beneath it.
      const hasBodyBelow = lines.slice(i + 1).some((x) => {
        const t = inner(x).trim();
        return t !== '' && !RULE.test(x) && !BORDER.test(x);
      });
      if (hasBodyBelow) {
        start = i;
        foundRule = true;
        break;
      }
    }
  }
  // For Codex dialogs without horizontal rules, cut after the last column-0 transcript bullet above the prompt
  // (never cutting on indented bullets inside a dialog body or on `›` cursor lines).
  if (!foundRule && kind === 'codex') {
    for (let i = lines.length - 1; i >= floor; i -= 1) {
      if (/^(?:[•✗■]|\s{0,2}└)/.test(lines[i]!)) {
        if (i + 1 < lines.length) start = i + 1;
        break;
      }
    }
  }
  // Include one header line directly above the rule if present (agy draws the header above the rule).
  if (start > 0 && RULE.test(raw[start]!)) {
    const above = lines[start - 1]?.trim() ?? '';
    if (above && above.length <= 60 && !/^[●○▸>…?│─]/.test(above)) start -= 1;
  }
  const chunk = lines
    .slice(start)
    .map((l) => inner(l).trim())
    .filter((l) => l !== '' && !RULE.test(l) && !BORDER.test(l));
  if (!chunk.length) return undefined;
  return chunk.slice(-20).join('\n').slice(0, 2000).trim() || undefined;
}
