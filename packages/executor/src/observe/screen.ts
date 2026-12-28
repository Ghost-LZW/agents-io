import type { PaneForm } from './pane-forms.js';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';

/*
 * What a terminal agent UI's screen says, for typed input (docs/design/observe-only §5.3 steps 2, 5
 * and 7, increment 4) and menus as cards (increment 5, §6): deterministic from the pane's visible
 * text as herdr reads it (`pane read --source visible --ansi`), plus `realpathSync` canonicalization
 * when an optional `cwd` is provided for outside-workspace path checks. Supports Claude Code
 * (`claude-code`), Antigravity CLI (`agy`), and Codex (`codex`).
 *
 * Raw screen text never leaves the executor (OV-10): an unrecognised dialog's choiceless "waiting in
 * the terminal" request carries only the one line that asks (`promptQuestion`), recognised screens
 * only the verdict (input guard) or the structured menu (cards).
 */

import { nativeKind, type NativeKind, NATIVE_KINDS } from './native-kind.js';
import { geminiMenu } from './gemini-forms.js';
import { openCodeMenu } from './opencode-forms.js';
import { geminiBox, nativeScreen, openCode } from './native-screen.js';

export type ScreenKind = 'claude-code' | 'agy' | 'codex' | NativeKind;

/**
 * `dialog.nav`: the harness's own navigation, opened by the person (a picker, an overlay, a side pane
 * holding the keys): nothing may be typed into it, yet it asks the person nothing, so it opens no
 * "waiting for an answer" request. A dialog without it may be a question.
 */
export type PaneScreen =
  | { kind: 'idle'; box: string; suggestion?: string }
  | { kind: 'dialog'; nav?: true }
  | { kind: 'working' }
  | { kind: 'unknown' };

export type ClaudeScreen = PaneScreen;

/** How many rows to inspect after trimming empty space below the UI. */
export const SCREEN_LINES = 40;
export const CODEX_PASTE_LINES = 80;

const RULE = /^\s*─{8,}\s*$/;
/** A horizontal divider rule with a title embedded between box-drawing dashes (e.g. Claude Code's named-session input box top border `───…─ title ─`). */
const LABELED_RULE = /^\s*(─+)\s+\S(?:.*\S)?\s+(─+)\s*$/;
const isTopRule = (l: string): boolean => {
  if (RULE.test(l)) return true;
  if (/[│╭╮╰╯]/.test(l)) return false;
  const m = LABELED_RULE.exec(l);
  return m !== null && m[1]!.length + m[2]!.length >= 8;
};
const FENCE = /^\s*[╌─]{8,}\s*$/;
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
  /Adding a new directory:/i,
];
const CLAUDE_WORKING = /esc to interrupt/i;
const CLAUDE_SUGGESTION = /^Try "[^"]*"$/;

/** Antigravity CLI (`agy`) screen cues. */
const AGY_FEEDBACK_Q = /How's the CLI experience so far\?/i;
const AGY_FEEDBACK_OPTS = /\[1\]\s*Good\s+\[2\]\s*Fine\s+\[3\]\s*Bad\s+\[0\]\s*Skip/i;
const AGY_PLACEHOLDER = /^(?:Auto mode|Plan mode|Accept[- ]edits(?: mode)?):.*\(shift\+tab to cycle\)$/i;
const AGY_WORKING_FOOTER = /\besc to cancel\b/i;
const AGY_SPINNER = /^\s*[\u2801-\u28ff]\s+(?:Working|Loading|Generating|Thinking|Running|\d+\/\d+\s+steps)/i;
const AGY_START_NOTICE = /^\s*[┃│]\s*esc to dismiss\s*$/i;
const AGY_NOTICE_LINE = /^\s*[┃│]\s*(.*)$/;
const AGY_NAV_FOOTER = /↑\/↓\s*Navigate/i;
/** agy's own completion list under its box (the `/` commands, `@` mentions): the person's typing, asking nothing. */
const AGY_COMPLETION_FOOTER = /↑\/↓\s*Navigate\b.*\btab\s+Complete\b/i;
const AGY_CONFIRM_FOOTER = /↑\/↓\s*Navigate\b.*\benter\s+(?:Confirm|Select)\b/i;
const AGY_DIALOG_FOOTER = /(?:↑\/↓\s*Navigate|\benter\s+(?:Confirm|Select)\b|\besc\s+Skip\b|\bf\s+full diff\b|\be\s+edit\b)/i;
const AGY_PROMPT_QUESTION =
  /(?:Allow (?:access to this (?:file|URL)|creation of this file|calling this tool|administrator elevation|remote debugging|sandbox bypass)|Run this command\?|Accept this file edit|Do you trust the contents of this project\?|Requesting permission for:|Question\s+\d+\/\d+:)/i;

/** Codex CLI (`codex`) screen cues. */
const CODEX_PROMPT = /^[›>](?:\s|$)/;
const CODEX_MENU_LINE = /^[›>]\s*\d+[.)]\s/;
const CODEX_WORKING = /(?:\besc to interrupt\b|\btab to queue\b)/i;
const CODEX_QUEUE_TIP = /\bTip:\s+Press\s+tab to queue\b/gi;
const CODEX_STATUS = /^\s{1,4}\S.*·\s*(?:~\/?|\/|\.\.?\/|\d+%\s*(?:left|context))/i;
const CODEX_FOOTER = /(?:^\s*⌃\/ for side\s*$|\?\s+for shortcuts|←\s*for agents|\bf2\s+to view\b|\b\d+%\s*context left\b)/i;
// While steering, Codex replaces the shortcut hints with Tab and keeps the goal's
// status right-aligned on the same row. Match the whole row, never a menu or text after it.
const CODEX_QUEUE_FOOTER =
  /^\s*tab to queue(?: message)?(?: · ⌃\/ for side)?(?:\s+(?:(?:Pursuing goal|Goal (?:achieved|unmet))(?: \(\d+[dhms](?: \d+[dhms]){0,3}\))?|Goal (?:paused|stalled|hit usage limits) \(\/goal resume\)|Goal abandoned))?\s*$/i;
const CODEX_PLACEHOLDER = /^(?:Ask Codex to do anything|Ask a follow-up question|Explain this codebase|Improve documentation in @\S+|Summarize recent commits|Find and fix a bug in @\S+|Write tests for @\S+|Implement \{feature\})$/i;
const CODEX_DIALOG_FOOTER =
  /(?:Press enter to (?:confirm|continue|select|submit)|\b(?:enter|return)\s+(?:to\s+)?(?:continue|select|confirm|submit(?:\s+answer)?)\b|\btab to add notes\b|\besc\s+(?:to\s+)?(?:cancel|skip|back|go back|close|exit|dismiss)\b|\bq\s+to\s+(?:quit|close)\b|↑\/↓\s*(?:to\s+)?(?:navigate|scroll|move|select)|\bspace\s+to\s+toggle\b)/i;
const CODEX_PICKER_TITLE = /^\s*(?:Select Model(?:\s+and\s+Effort)?|Resume a previous session|Select a session|Select Approval(?:\s+Mode)?|Select Permissions?|Select Personality|Select Reasoning Effort|Switch Account)\s*$/i;
const CODEX_OVERLAY = /(?:\bT\s+R\s+A\s+N\s+S\s+C\s+R\s+I\s+P\s+T\b|^\s*(?:Select Model(?:\s+and\s+Effort)?|Resume a previous session|Select a session|Select Approval(?:\s+Mode)?|Select Permissions?|Select Personality|Select Reasoning Effort|Switch Account)\s*$|⇧←)/i;
/** Of the overlays, the one that points at a question waiting elsewhere (`⇧← pending question`): the rest are Codex's own navigation. */
const CODEX_PENDING = /⇧←/;
const CODEX_PROMPT_TITLE = /^(?:Would you like to\b|Do you trust\b|Trust this folder\?|Hooks need review\b|Update available\b|Question\s+\d+\/\d+)/i;
const CODEX_HISTORY_STOP = /^\s*(?:[•✗■›]|└)/;
const CODEX_BG = /\x1b\[(?:[0-9;]*;)?48;(?:2;\d+;\d+;\d+|5;\d+)/;

const strip = (l: string) => l.replace(/\s+$/, '');
/** Terminal escape sequences (`pane read --ansi`): CSI (colours, cursor), OSC (titles, links), and single ESC pairs. */
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const plain = (l: string) => l.replace(ESCAPES, '');
const ASCII_ART = /[\u2591\u2592\u2593\u2588\u2584\u2580]/;
const DOT_DIVIDER = /^\s*\.{8,}/;
const isArtLine = (l: string): boolean => ASCII_ART.test(l) || DOT_DIVIDER.test(l);

/**
 * A line's text that is not drawn muted: Claude Code draws its suggested next prompt dim (SGR 2),
 * and agy draws its mode placeholder in dark gray (SGR 38;5;8 / 90 / 2), while a person's typing
 * is plain. Skips extended color payloads (`38;2;r;g;b`, `48;5;n`, etc.) so their `2` is never
 * mistaken for SGR 2 (dim).
 */
function unmuted(raw: string, gray256 = false, ignoreInverse = false): string {
  let dim = false;
  let grayFg = false;
  let inverse = false;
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
          inverse = false;
        } else if (c === 22) dim = false;
        else if (c === 2) dim = true;
        else if (c === 7) inverse = true;
        else if (c === 27) inverse = false;
        else if (gray256 && c === 90) grayFg = true;
        else if (gray256 && (c === 39 || (c >= 30 && c <= 37) || (c >= 91 && c <= 97))) grayFg = false;
      }
      continue;
    }
    if (!dim && !grayFg && !(ignoreInverse && inverse)) out += plain(part);
  }
  return out;
}

/** Only a dim placeholder is empty. A manual draft can spell the placeholder
 * verbatim. Claude paints the first letter in inverse video under its cursor.
 * Require the focused editor hint and the same visible screen except for the
 * exact field text. A wrapped or abbreviated paste cannot be confirmed. */
export function claudeDraftCheck(screen: string, target: number, text: string): ((after: string) => boolean) | undefined {
  const rows = visibleTail(claudeMainText(screen), SCREEN_LINES);
  const lines = rows.map(line => plain(line).trimEnd());
  const prefix = `❯ ${target}. `;
  const row = lines.findLastIndex(line => line.trim() === prefix + 'Type something.');
  if (row < 0 || ![prefix.trim(), prefix + 'T'].includes(unmuted(rows[row]!).trim()) ||
      lines[row + 2]?.trim() !== `${target + 1}. Chat about this` ||
      !lines.at(-1)?.includes('ctrl+g to edit in Vim')) return;
  lines[row] = lines[row]!.replace(/Type something\.$/, () => text);
  return after => {
    const next = visibleTail(claudeMainText(after), SCREEN_LINES);
    return next.length === lines.length && next.every((line, i) => plain(line).trimEnd() === lines[i]) &&
      unmuted(next[row]!).trim() === prefix + text;
  };
}

/** Codex onboarding starts at the top of the viewport. Drop blank (also ANSI-painted)
 * rows before taking the tail, or a tall terminal hides the entire prompt. */
export function visibleTail(text: string, count: number): string[] {
  const rows = text.replace(/\r\n?/g, '\n').split('\n');
  while (rows.length && !plain(rows[rows.length - 1]!).trim()) rows.pop();
  return rows.slice(-count);
}

/** Normalise the bottom `SCREEN_LINES` lines with trailing blanks removed. */
function tailLines(text: string, count = SCREEN_LINES): { raw: string[]; lines: string[] } {
  const raw = visibleTail(text, count);
  const lines = raw.map((l) => strip(plain(l).replace(/\u00a0/g, ' ')));
  return { raw, lines };
}

export function openCodeInterruptArmed(text: string) {
  const footer = tailLines(text, 3).lines.at(-1);
  return !!footer && /\besc again to interrupt\b/i.test(footer) && /\b(?:ctrl\+p commands|shift\+tab agents)\b/i.test(footer);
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
  if (nativeKind(kind)) {
    const { raw, lines } = tailLines(text);
    if (kind === 'gemini') {
      if (geminiMenu(text)) return { kind: 'dialog' };
      const box = geminiBox(lines, raw);
      if (box.kind !== 'unknown') return box;
    }
    return nativeScreen(kind, lines, i => !unmuted((raw[i] ?? '').replace(/\x1b\[38;2;128;128;128m/g, '\x1b[90m'), true).replace(/[│┃❯›>]/g, '').trim());
  }
  if (kind === 'agy') return readAgyScreen(text);
  if (kind === 'codex') return readCodexScreen(text);
  return readClaudeScreen(text);
}

function idleVerdict(bodyRaw: string[], boxTextValue: string, promptRe: RegExp, fallbackPrompt: string, placeholder: RegExp, gray256: boolean, toText = boxText): PaneScreen {
  if (bodyRaw.some((l) => l.includes('\x1b'))) {
    const extract = (ignoreInverse: boolean) =>
      toText(bodyRaw.map((l) => strip(unmuted(l, gray256, ignoreInverse).replace(/\u00a0/g, ' '))).map((l, i) => (i === 0 && !promptRe.test(l) ? `${fallbackPrompt} ${l}` : l)));
    const typed = extract(false);
    if (typed === '' && boxTextValue !== '') return { kind: 'idle', box: '', suggestion: boxTextValue };
    // Claude Code renders the idle cursor over the first character of a dim suggestion with SGR 7 (reverse video).
    // Only treat this as an empty box when the sole non-muted text is a single inverse-video cursor cell and all remaining characters are muted.
    if (typed !== '' && [...typed].length === 1 && boxTextValue.length > 1 && extract(true) === '') {
      return { kind: 'idle', box: '', suggestion: boxTextValue };
    }
    if (typed !== '') return { kind: 'idle', box: boxTextValue };
  }
  return placeholder.test(boxTextValue) ? { kind: 'idle', box: '', suggestion: boxTextValue } : { kind: 'idle', box: boxTextValue };
}

/** The screen's verdict (Claude Code). */
export function readClaudeScreen(text: string): ClaudeScreen {
  const main = claudeMainText(text);
  const { raw, lines } = tailLines(main);
  if (!lines.length) return { kind: 'unknown' };
  const tail = lines.slice(Math.max(0, lines.length - FOOTER_MAX - 9));
  if (tail.some((l) => CLAUDE_WORKING.test(l))) return { kind: 'working' };
  if (readClaudeMenu(main) !== undefined) return { kind: 'dialog' };
  const box = findBox(lines);
  const below = box ? lines.slice(box.end + 1) : tail;
  if (below.some((l) => CLAUDE_DIALOG.some((d) => d.test(l)))) return { kind: 'dialog' };
  if (!box) return tail.some((l) => CLAUDE_DIALOG.some((d) => d.test(l))) ? { kind: 'dialog' } : { kind: 'unknown' };
  if (CLAUDE_DIALOG[0]!.test(lines[box.start + 1] ?? '')) return { kind: 'dialog' };
  if (lines.slice(Math.max(0, box.start - 12), box.start).some((l) => CLAUDE_DIALOG[0]!.test(l))) return { kind: 'dialog' };
  return idleVerdict(raw.slice(box.start + 1, box.end), box.text, PROMPT, '❯', CLAUDE_SUGGESTION, false);
}

/**
 * Whether a harness's terminal takes a message typed while the agent works and hands it to the agent
 * itself, mid-turn (`ObserveDeclaration.typeAhead`, observe-only §5.8, INVARIANTS IN-11):
 *
 * - `claude-code`: yes. Its box stays under the spinner while it works; a message entered there is
 *   queued by Claude Code (`queue-operation` `enqueue`) and handed to the model at its next step (an
 *   `attachment` `queued_command` in the running turn), or, when the turn ends first, run as the next
 *   prompt (`promptSource: "queued"`). Each of these lines is a receipt.
 * - `agy`: Enter uses the live Queued Messages setting. Only promote our own queued preview
 *   when the TUI offers Alt+M. A USER_INPUT transcript record is the receipt in either mode.
 */
export const TYPES_WHILE_WORKING: Readonly<Record<ScreenKind, boolean>> = {
  ...Object.fromEntries(NATIVE_KINDS.map(k => [k, false])) as Record<NativeKind, boolean>,
  'claude-code': true, codex: true, agy: true, opencode: true, gemini: true,
};

/**
 * The input box a message can be typed into now, as an idle verdict (its text, or a dim suggestion):
 * the idle screen's box; or, for a harness whose terminal takes input while it works
 * (`TYPES_WHILE_WORKING`), the box a working screen shows, when no menu, permission prompt or
 * question shows anywhere on it. Undefined: nothing may be typed now.
 */
export function typeableBox(kind: ScreenKind, text: string): Extract<PaneScreen, { kind: 'idle' }> | undefined {
  const sc = readScreen(kind, text);
  if (sc.kind === 'idle') return sc;
  if (sc.kind !== 'working' || !TYPES_WHILE_WORKING[kind]) return undefined;
  const { raw, lines } = tailLines(text);
  if (kind === 'gemini') {
    const box = geminiBox(lines, raw, true);
    return box.kind === 'idle' ? box : undefined;
  }
  if (kind === 'opencode') {
    const box = openCode(lines, () => false, true);
    return box.kind === 'idle' ? box : undefined;
  }
  if (kind === 'codex') {
    const side = sideMain(raw, lines);
    if (side) return side.mainFocused ? typeableBox(kind, side.main) : undefined;
    const composer = findCodexBox(raw, lines);
    if (!composer) return undefined;
    const { start, end } = composer;
    const nearby = lines.slice(Math.max(0, start - 12));
    if (nearby.some(row => CODEX_DIALOG_FOOTER.test(row) || CODEX_OVERLAY.test(row) || CODEX_PROMPT_TITLE.test(row.trim()) || CODEX_MENU_LINE.test(row.trim()))) return undefined;
    const footer = lines.slice(end).filter(row => row.trim() && !RULE.test(row));
    if (footer.some(row => row.includes('│') || !(CODEX_STATUS.test(row) || CODEX_FOOTER.test(row) || CODEX_QUEUE_FOOTER.test(row)))) return undefined;
    if (!lines.slice(Math.max(0, start - 12), start).some(row => /\besc to interrupt\b/i.test(row)) && !footer.some(row => /\btab to queue\b/i.test(row))) return undefined;
    const verdict = idleVerdict(raw.slice(start, end), composer.text, CODEX_PROMPT, '›', CODEX_PLACEHOLDER, false, codexBoxText);
    return verdict.kind === 'idle' ? verdict : undefined;
  }
  if (kind === 'agy') {
    const box = findBox(lines);
    if (!box) return undefined;
    // A busy agy can keep its cancel footer while asking a question or completing a command.
    // The pasted message itself may contain the very same words.
    const near = [...lines.slice(Math.max(0, box.start - 4), box.start), ...lines.slice(box.end + 1)];
    if (near.some(row => AGY_DIALOG_FOOTER.test(row) || AGY_PROMPT_QUESTION.test(row))) return undefined;
    const verdict = idleVerdict(raw.slice(box.start + 1, box.end), box.text, PROMPT, '>', AGY_PLACEHOLDER, true);
    return verdict.kind === 'idle' ? verdict : undefined;
  }
  if (kind !== 'claude-code') return undefined;
  const main = claudeMainText(text);
  const { raw: claudeRaw, lines: claudeLines } = tailLines(main);
  if (readClaudeMenu(main) !== undefined) return undefined;
  const box = findBox(claudeLines);
  if (!box) return undefined;
  // A dialog's words in or around the box (below it, or in the dozen lines above it) mean it is asking.
  const near = claudeLines.slice(Math.max(0, box.start - 12));
  if (near.some((l) => CLAUDE_DIALOG.some((d) => d.test(l)))) return undefined;
  const v = idleVerdict(claudeRaw.slice(box.start + 1, box.end), box.text, PROMPT, '❯', CLAUDE_SUGGESTION, false);
  return v.kind === 'idle' ? v : undefined;
}

/** agy 1.4+ shows this action only for a message that Enter queued. A preview may be
 * ellipsized on a narrow terminal. A pending send, a second queue entry, a new draft, a
 * dialog or a different keybinding is not an invitation to press Alt+M. Never treat an
 * arbitrary key name printed by the agent as a keystroke. */
export function agyOffersSendNow(screen: string, message: string): boolean {
  const { lines } = tailLines(screen);
  const box = findBox(lines);
  if (!box || !lines.slice(box.end + 1).some(row => /(?:press\s+)?(?:up|↑) to edit queued messages/i.test(row))) return false;
  const last = lines[box.start - 1] ?? '';
  const hint = /^\s*▸\s*(.+?)\s+\((?:alt|option)\+m to send immediately\)\s*$/i.exec(last);
  if (!hint || typeableBox('agy', screen)?.box !== '') return false;
  if (lines.slice(Math.max(0, box.start - 10), box.start - 1).some(row => /^\s*▸.*\(.*to send immediately\)\s*$/i.test(row))) return false;
  const preview = hint[1]!.trim().replace(/\s+/g, ' ');
  const sent = message.trim().replace(/\s+/g, ' ');
  if (sent === preview) return true;
  const prefix = preview.replace(/(?:\.\.\.|…)$/, '').trimEnd();
  return prefix.length > 0 && prefix !== preview && sent.startsWith(prefix);
}

/**
 * agy opens a completion list even for a fully typed /model command. Enter
 * commits the highlighted row, which can be a variant of the exact base ID.
 * Use only after a confirmed paste into an empty, idle box. This screen is
 * still navigation for every other purpose, including starting a delivery.
 */
export function agyModelCompletion(screen: string, command: string): boolean {
  const wanted = /^\/model ([a-zA-Z0-9_.:/+-]+)$/.exec(command)?.[1];
  if (!wanted) return false;
  const { lines } = tailLines(screen);
  const box = findBox(lines);
  if (!box || box.text !== command) return false;
  const below = lines.slice(box.end + 1);
  const end = below.findIndex(row => AGY_COMPLETION_FOOTER.test(row) && /\benter\s+Select\b/i.test(row));
  if (end < 1 || below.some(row => AGY_PROMPT_QUESTION.test(row) || /\benter\s+Confirm\b/i.test(row))) return false;
  const selected = below.slice(0, end).filter(row => /^\s*>\s+/.test(row));
  if (selected.length !== 1) return false;
  const row = selected[0]!.trimEnd();
  const value = /\s(\S+)$/.exec(row)?.[1];
  if (value === wanted) return true;
  const level = /\s\((low|medium|high|xhigh|max)\)\s+\S+$/i.exec(row)?.[1]?.toLowerCase();
  return !!level && value === wanted + '-' + level;
}

/** The screen's verdict (Antigravity CLI, `agy`). */
export function readAgyScreen(text: string): PaneScreen {
  const { raw, lines } = tailLines(text);
  if (!lines.length || isFeedbackPrompt('agy', text)) return { kind: 'unknown' };
  // Check menus and dialogs BEFORE `esc to cancel`: agy keeps `esc to cancel` in its footer while a confirmation menu is open.
  if (readAgyMenu(text) !== undefined) return { kind: 'dialog' };
  const box = findBox(lines);
  const tail = lines.slice(Math.max(0, lines.length - FOOTER_MAX - 9));
  if (tail.some((l) => AGY_START_NOTICE.test(l))) return { kind: 'dialog' };
  const below = box ? lines.slice(box.end + 1) : tail;
  // The `/` or `@` completion list the person opened by typing (idle or while it works): its own navigation, no question.
  if (below.some((l) => AGY_COMPLETION_FOOTER.test(l))) return { kind: 'dialog', nav: true };
  if (below.some((l) => AGY_NAV_FOOTER.test(l))) return { kind: 'dialog' };
  if (!box && tail.some((l) => AGY_DIALOG_FOOTER.test(l) || AGY_PROMPT_QUESTION.test(l))) return { kind: 'dialog' };
  const footer = box ? lines.slice(box.end + 1) : lines.slice(Math.max(0, lines.length - 4));
  const aboveBox = box ? lines.slice(Math.max(0, box.start - 6), box.start) : tail;
  if (footer.some((l) => AGY_WORKING_FOOTER.test(l) || /(?:up|↑) to edit queued messages/i.test(l)) || aboveBox.some((l) => AGY_SPINNER.test(l))) return { kind: 'working' };
  if (!box) return { kind: 'unknown' };
  return idleVerdict(raw.slice(box.start + 1, box.end), box.text, PROMPT, '>', AGY_PLACEHOLDER, true);
}

function hasCodexWorking(lines: string[]): boolean {
  return CODEX_WORKING.test(lines.join('\n').replace(CODEX_QUEUE_TIP, ' '));
}

/** The screen's verdict (Codex CLI, `codex`). */
export function readCodexScreen(text: string): PaneScreen {
  const { raw, lines } = tailLines(text);
  if (!lines.length) return { kind: 'unknown' };
  // A visible sidebar may be passive. Only the main column supplies the draft, and only an
  // explicit main-focus hint lets its idle composer take keys beside another pane.
  const side = sideMain(raw, lines);
  if (side) {
    const sc = readCodexScreen(side.main);
    return sc.kind === 'idle' && !side.mainFocused ? { kind: 'dialog', nav: true } : sc;
  }
  if (readCodexMenu(text) !== undefined) return { kind: 'dialog' };
  const tail = lines.slice(Math.max(0, lines.length - FOOTER_MAX - 9));
  if (tail.some((l) => CODEX_OVERLAY.test(l))) return tail.some((l) => CODEX_PENDING.test(l)) ? { kind: 'dialog' } : { kind: 'dialog', nav: true };
  if (hasCodexWorking(tail)) return { kind: 'working' };
  const box = findCodexBox(raw, lines);
  const footer = box ? lines.slice(box.end) : tail;
  if (footer.some((l) => CODEX_DIALOG_FOOTER.test(l))) return { kind: 'dialog' };
  if (!box) {
    // Check `CHECKBOX` only when neither working nor an idle composer box is visible so markdown `☐` checklists never misfire.
    if (tail.some((l) => CODEX_DIALOG_FOOTER.test(l) || CODEX_PROMPT_TITLE.test(l) || CHECKBOX.test(l.trim()))) return { kind: 'dialog' };
    return { kind: 'unknown' };
  }
  return idleVerdict(raw.slice(box.start, box.end), box.text, CODEX_PROMPT, '›', CODEX_PLACEHOLDER, false, codexBoxText);
}

/** Terminal cells a character takes: two for East Asian wide and fullwidth characters and wide emoji, none for combining marks. */
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;
const ZERO_WIDTH = /[\u0300-\u036f\u200b-\u200f\ufe00-\ufe0f]/u;
const cells = (ch: string): number => (ZERO_WIDTH.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1);

/** The string index of the character at terminal column `col` of a plain line, or -1. */
function atColumn(line: string, col: number): number {
  let w = 0;
  let i = 0;
  for (const ch of line) {
    if (w === col) return i;
    if (w > col) return -1;
    w += cells(ch);
    i += ch.length;
  }
  return -1;
}

/** A raw (`--ansi`) line cut before terminal column `col`, its escapes kept. */
function cutColumns(raw: string, col: number): string {
  const esc = new RegExp(ESCAPES.source, 'y');
  let w = 0;
  let i = 0;
  while (i < raw.length) {
    esc.lastIndex = i;
    const m = esc.exec(raw);
    if (m) {
      i += m[0].length;
      continue;
    }
    const ch = String.fromCodePoint(raw.codePointAt(i)!);
    if (w + cells(ch) > col) break;
    w += cells(ch);
    i += ch.length;
  }
  return raw.slice(0, i);
}

/** How many bottom lines must show a side pane's separator in the same column. */
const SIDE_ROWS = 4;

/**
 * The main column's text when a side pane is drawn right of it (a `│` after a space, in one column on
 * each of the bottom lines), else undefined. "Focus sidebar" means focus is currently in the
 * main pane. With a second chat, Codex shows the switch-to-side hint in the main footer instead.
 * A blank, unknown, or interactive sidebar footer on its own proves nothing about keyboard focus.
 */
function sideMain(raw: string[], lines: string[]): { main: string; mainFocused: boolean } | undefined {
  if (lines.length < SIDE_ROWS) return undefined;
  const foot = lines[lines.length - 1]!;
  const at = foot.search(/\s│(?:\s|$)/);
  if (at < 0) return undefined;
  // An active side chat can blank the main footer and put its own composer on the right.
  // Keep a short left margin (such as a dialog's left border) out of the split detector.
  if (at < 12 && foot.slice(0, at).trim() === '') return undefined;
  let col = 0;
  for (const ch of foot.slice(0, at + 1)) col += cells(ch);
  if (!lines.slice(-SIDE_ROWS).every((l) => l[atColumn(l, col)] === '│')) return undefined;
  const right = foot.slice(at + 2).trim();
  const mainFocused = /^⌃x s focus sidebar$/i.test(right) ||
    (right === '' && /(?:^|\s)⌃\/ for side(?:\s|$)/i.test(foot.slice(0, at)));
  return { main: raw.map((r) => cutColumns(r, col)).join('\n'), mainFocused };
}

/** Minimum terminal column and consecutive rows for Claude Code's right-hand split side panel (e.g. DiffPanel). */
const CLAUDE_SIDE_MIN_COL = 24;
const CLAUDE_SIDE_MIN_ROWS = 6;

/**
 * Find the display column of a contiguous right-hand side-panel divider (`│`) ending at `splitEnd`
 * and running up to the top of the visible screen (within 2 rows of row 0, to allow a top tab bar).
 * Requires interior placement (`col >= 24`), non-empty content strictly right of `│` on at least 2
 * rows, and no box-drawing right corners (`╮`/`┐` above or `╯`/`┘` below) at `col`.
 */
function findClaudeSideCol(lines: string[], splitEnd: number): { col: number; runStart: number } | undefined {
  const endLine = lines[splitEnd];
  if (!endLine) return undefined;
  const candidates: number[] = [];
  let w = 0;
  for (const ch of endLine) {
    if (ch === '│' && w >= CLAUDE_SIDE_MIN_COL) candidates.push(w);
    w += cells(ch);
  }
  for (const col of candidates) {
    let i = splitEnd;
    while (i >= 0) {
      const idx = atColumn(lines[i]!, col);
      if (idx < 0 || lines[i]![idx] !== '│') break;
      i -= 1;
    }
    const runStart = i + 1;
    if (splitEnd - runStart + 1 < CLAUDE_SIDE_MIN_ROWS || runStart > 2) continue;
    if (runStart > 0) {
      const aboveIdx = atColumn(lines[runStart - 1]!, col);
      if (aboveIdx >= 0 && /[╮┐]/.test(lines[runStart - 1]![aboveIdx]!)) continue;
    }
    if (splitEnd + 1 < lines.length) {
      const belowIdx = atColumn(lines[splitEnd + 1]!, col);
      if (belowIdx >= 0 && /[╯┘]/.test(lines[splitEnd + 1]![belowIdx]!)) continue;
    }
    let rightNonEmpty = 0;
    for (let r = runStart; r <= splitEnd; r += 1) {
      const idx = atColumn(lines[r]!, col);
      if (idx >= 0 && lines[r]!.slice(idx + 1).trim() !== '') {
        rightNonEmpty += 1;
        if (rightNonEmpty >= 2) break;
      }
    }
    if (rightNonEmpty >= 2) return { col, runStart };
  }
  return undefined;
}

/**
 * Strip Claude Code's right-hand split panel (e.g. `DiffPanel`: `│ 23 files changed ...`,
 * `source: Current ▾`) when present, keeping either the full-height left column (dialogs / prompts
 * rendered beside the panel) or the split region above a full-width bottom composer intact.
 * Returns `text` unchanged when no side panel is detected.
 */
function claudeMainText(text: string): string {
  const { raw, lines } = tailLines(text);
  if (lines.length < CLAUDE_SIDE_MIN_ROWS) return text;
  let splitEnd = lines.length - 1;
  let found = findClaudeSideCol(lines, splitEnd);
  if (!found) {
    const floor = Math.max(CLAUDE_SIDE_MIN_ROWS - 1, lines.length - 1 - FOOTER_MAX - 12);
    for (let end = lines.length - 2; end >= floor; end -= 1) {
      const next = lines[end + 1]!;
      const next2 = lines[end + 2];
      const startsFullBottom =
        isTopRule(next) ||
        BORDER.test(next) ||
        (next.trim() === '' && next2 !== undefined && (isTopRule(next2) || BORDER.test(next2)));
      if (!startsFullBottom) continue;
      const candidate = findClaudeSideCol(lines, end);
      if (candidate) {
        splitEnd = end;
        found = candidate;
        break;
      }
    }
  }
  if (!found) return text;
  const { col, runStart } = found;
  return raw
    .map((r, i) => (i >= runStart && i <= splitEnd ? cutColumns(r, col) : r))
    .join('\n');
}

/** Codex's bottom-most `› ` (or `> `) input box with its status/shortcut footer below (`end` is the closing boundary). */
function findCodexBox(raw: string[], lines: string[], limit = SCREEN_LINES): { start: number; end: number; text: string } | undefined {
  for (let start = lines.length - 2; start >= Math.max(0, lines.length - limit); start -= 1) {
    const l = lines[start]!;
    if (!CODEX_PROMPT.test(l) || CODEX_MENU_LINE.test(l)) continue;
    const shaded = CODEX_BG.test(raw[start]!);
    let end = -1;
    let ruleAt = -1;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (shaded && CODEX_BG.test(raw[i]!)) continue;
      if (!shaded && ruleAt < 0 && RULE.test(lines[i]!)) {
        ruleAt = i;
        continue;
      }
      const queueOnly = (shaded || ruleAt >= 0) && i === lines.length - 1 && CODEX_QUEUE_FOOTER.test(lines[i]!);
      if (CODEX_STATUS.test(lines[i]!) || CODEX_FOOTER.test(lines[i]!) || queueOnly) {
        end = i;
        break;
      }
    }
    if (end < 0) continue;
    const footerLines = lines.slice(end).filter((x) => x.trim() !== '');
    if (footerLines.length > 4) continue;
    if (footerLines.some((x) => CODEX_DIALOG_FOOTER.test(x) || CODEX_OVERLAY.test(x))) return undefined;
    const bodyEnd = ruleAt >= 0 ? ruleAt : end;
    if (ruleAt >= 0 && lines.slice(ruleAt + 1, end).some((x) => x.trim() !== '')) continue;
    const badCont = lines
      .slice(start + 1, bodyEnd)
      .some((x, idx) => x.trim() !== '' && (shaded ? !CODEX_BG.test(raw[start + 1 + idx]!) : !/^\s{2,}/.test(x)));
    if (badCont) continue;
    return { start, end: bodyEnd, text: codexBoxText(lines.slice(start, bodyEnd)) };
  }
  return undefined;
}

export function exactTallCodexPaste(screen: string, text: string): boolean {
  const { raw, lines } = tailLines(screen, CODEX_PASTE_LINES);
  if (lines.length <= SCREEN_LINES || sideMain(raw, lines) !== undefined || hasCodexWorking(lines)) return false;
  if (lines.some(row => CODEX_OVERLAY.test(row) || CODEX_DIALOG_FOOTER.test(row) || CODEX_PROMPT_TITLE.test(row.trim()))) return false;
  const box = findCodexBox(raw, lines, CODEX_PASTE_LINES);
  if (!box || box.start >= lines.length - SCREEN_LINES || box.start < 1) return false;
  if (!RULE.test(lines[box.start - 1]!) || !RULE.test(lines[box.end]!)) return false;
  const footer = lines.slice(box.end + 1);
  if (!CODEX_STATUS.test(footer[0] ?? '') || footer.slice(1).some(row => !CODEX_FOOTER.test(row))) return false;
  const rows = text.split('\n');
  return rows.length === box.end - box.start && rows.every((row, index) => {
    const expected = `${index === 0 ? '› ' : '  '}${row}`.trimEnd();
    const at = box.start + index;
    return lines[at] === expected && strip(unmuted(raw[at]!)) === expected;
  });
}

function codexBoxText(body: string[]): string {
  const first = body[0]!.replace(CODEX_PROMPT, '');
  return [first, ...body.slice(1)].map((l) => l.trim()).join('\n').trim();
}

/** The bottom-most input box: its lines (start..end, borders included) and its text (lines joined with `\n`). */
function findBox(lines: string[]): { start: number; end: number; text: string } | undefined {
  for (let end = lines.length - 1; end >= Math.max(0, lines.length - 1 - FOOTER_MAX - 1); end -= 1) {
    const l = lines[end]!;
    if (RULE.test(l)) {
      let start = end - 1;
      while (start >= 0 && !isTopRule(lines[start]!)) start -= 1;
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

export type MenuRole = 'allow_once' | 'allow_session' | 'deny';
export type MenuHeld = 'persists' | 'free_text' | 'mode';
export type PromptClass = 'trust' | 'add_dir' | 'login' | 'cosmetic' | 'bypass_warning' | 'api_key' | 'hooks';
export interface ReadMenuOptions {
  cwd?: string;
}

export interface MenuOption {
  n: number;
  label: string;
  description?: string;
  role?: MenuRole;
  /** Shown on the card but never pressed from it (the person chooses it in the terminal). */
  held?: MenuHeld;
}

export interface PaneMenu {
  horizontal?: true;
  form?: PaneForm;
  kind: 'permission' | 'question';
  codexWriteIn?: number;
  claudeWriteIn?: number;
  target?: 'file' | 'command' | 'url' | 'tool';
  trust?: boolean;
  /** Directory path named on an `add_dir` trust screen (extracted from the prompt body, never `cwd`). */
  trustDir?: string;
  promptClass?: PromptClass;
  denyKey?: 'escape' | 'option';
  allowDeny?: boolean;
  elevated?: boolean;
  network?: boolean;
  header?: string;
  title: string;
  preview?: string;
  options: MenuOption[];
  cursor: number;
  fp: string;
}

export type ClaudeMenu = PaneMenu;

const BORDER = /^\s*[╭╰][─╌]+[╮╯]\s*$/;
const FOOTER = /\? for shortcuts/;
const CHECKBOX = /^(\[[ xX✓✔]?\]|[☐☑☒◯◉●○])\s/;
const ALLOW_ONCE = /^yes(?:,\s*(?:proceed|allow(?:\s+(?:once|this time))?))?\.?$/i;
const ALLOW_SESSION = /^yes,\s*(?:and\s+)?(?:(?:don'?t|do not) ask again|always allow|allow\b)/i;
const SESSION_ONLY = /\b(?:during|for|in) this (?:session|conversation)\b/i;
const FREE_TEXT = /^(?:type something|type here|other \(type|write-in\b|chat about this\b)/i;
const MODE = /\b(auto-accept|accept edits|bypass permissions|dangerously|don'?t ask again|auto mode)\b/i;
const MODE_BROADEN = /\b(auto-accept|accept edits|bypass permissions|dangerously|auto mode)\b/i;
const YES_AND = /^yes, (?:and\b|use auto mode\b)/i;
const DENY = /^no\b/i;
const CLAUDE_FILE = /\b(make this edit|edit|create|write|overwrite)\b/i;
const COMMAND_CUE = /\b(?:bash command|run (?:this |the following )?command|run command|execute command|shell command)\b/i;
const URL_CUE = /\b(?:webfetch|websearch|web fetch|web search|fetch url|allow access to this url|open url|browse)\b/i;
const NETWORK_CUE = /\b(?:network access|web\s*fetch|web\s*search|mcp__\S+|mcp tool|remote debugging)\b|https?:\/\//i;
const CONTINUE_LINE = /^\s*(?:press\s+(?:enter|return)\s+to\s+continue|press\s+any\s+key\s+to\s+continue)(?:\.{1,3}|…)?\s*$/i;
const CONTINUE_COSMETIC_CUE = /\b(?:security notes|release notes|what's new|get started)\b/i;
const LOGIN_CUE = /\b(?:select login method|choose how you want to use (?:codex|claude|antigravity)|sign in (?:required|method)|log\s*in method)\b/i;
const LOGIN_OPTION = /^(?:sign in (?:with|another way)\b|log\s*in with\b|claude account with subscription\b|anthropic console account\b|use an api key\b)/i;
const BYPASS_CUE = /\bBypass Permissions mode\b/i;
const API_KEY_CUE = /\b(?:Detected a custom API key|Do you want to use this API key\?)\b/i;
/** Codex's start-up review of hooks new or changed since they were trusted ("Hooks need review", codex-cli 0.17x). */
const HOOKS_CUE = /^\s*Hooks need review\b/i;
const HOOKS_TRUST_ALL = /^trust all\b/i;
const TRUST_QUESTION = /\b(?:do you trust\b|trust this folder\b|quick safety check:.*trust)/i;
const TRUST_YES = /^(?:yes,?\s*(?:i trust this folder|proceed|continue)|trust and continue)\.?$/i;
const TRUST_NO = /^(?:no,?\s*(?:exit|quit|don'?t trust|cancel)|back to agent command center|quit$)\b/i;
const ADD_DIR_HEADER = /^adding a new directory:?$/i;
const ADD_DIR_QUESTION = /\b(?:is this a directory you created or one you trust|do you trust this directory|trust this directory)\b/i;
const ADD_DIR_YES = /^yes,?\s*(?:add it|i trust this directory|proceed|continue)\.?$/i;

const CODEX_FREE_TEXT = /^(?:none of the above|type something\b|type here\b|type your own\b|other \(type|write-in\b|yes,\s*and tell\b)/i;
const CODEX_ALWAYS_DENY = /^no,\s*(?:and\s+)?(?:always deny|never allow)\b/i;
const CODEX_ALLOW_SESSION = /^yes,\s*(?:and\s+)?(?:(?:don'?t|do not) ask again|allow\b.*\b(?:for|during|in) this (?:session|conversation)|always allow|allow all)\b/i;
const CODEX_PERSIST_CUE = /\b(?:always|permanently|all future|remember|don'?t ask|do not ask|for this (?:project|directory|workspace)|for these files|for commands that)\b/i;
const CODEX_MODE = /\b(?:auto-accept|accept edits|bypass permissions|dangerously|don'?t ask again|auto mode|full[- ]access|danger-full-access|workspace-write|never ask|yolo)\b/i;
const CODEX_MODE_BROADEN = /\b(?:auto-accept|accept edits|bypass permissions|dangerously|auto mode|full[- ]access|danger-full-access|workspace-write|never ask|yolo)\b/i;
const CODEX_ALLOW_ONCE = /^yes(?:,\s*(?:proceed|allow(?:\s+(?:once|this time))?|grant(?:\s+(?:once|this time))?|approve(?:\s+(?:once|this time))?|run(?:\s+(?:once|this time))?|continue))?\.?$/i;
const CODEX_FILE = /\b(?:make the following edits|make this edit|edit|create|write|overwrite|patch)\b/i;
const CODEX_ELEVATED = /\b(?:outside the sandbox|grant these permissions|escalat\w*|full[- ]access)\b/i;

const AGY_FREE_TEXT = /^(?:write-in\b|type something\b|type here\b|other \(type|no,\s*and tell\b|yes,\s*and tell\b)/i;
const AGY_ALWAYS_DENY = /^no,\s*and always deny\b/i;
const AGY_ALLOW_ALWAYS = /^yes,\s*(?:and\s+)?(?:always allow|always grant|(?:don'?t|do not) ask again|allow all)\b/i;
const AGY_PERSIST_CUE = /\b(?:always|permanently|all future|don'?t ask|do not ask)\b/i;
const AGY_ALLOW_ONCE = /^yes(?:,\s*(?:proceed|approve|elevate|allow\b|accept\b|grant permission\b|run\b).*)?\.?$/i;
const AGY_DENY = /^no(?:,\s*(?:deny\b|reject\b|cancel\b).*)?\.?$/i;
const AGY_WRITE_FILE = /\b(?:create file|creation of this file|edit file|make this edit|this file edit|delete file|write|overwrite)\b/i;
const AGY_ELEVATED = /\b(?:administrator elevation|sandbox bypass|outside (?:the )?(?:project|workspace))\b/i;

type OptionClass = { role?: MenuRole; held?: MenuHeld };
interface PermRules {
  suffixRe: RegExp;
  freeText: RegExp;
  alwaysDeny: RegExp;
  allowSession: RegExp;
  persistCue: RegExp;
  mode: RegExp;
  modeBroaden: RegExp;
  allowOnce: RegExp;
  deny: RegExp;
}

function classifyByRules(label: string, r: PermRules): OptionClass {
  const l = label.replace(r.suffixRe, '').trim();
  if (r.freeText.test(l)) return { held: 'free_text' };
  if (r.alwaysDeny.test(l)) return { held: 'persists' };
  if (r.modeBroaden.test(l)) return { held: 'mode' };
  if (r.allowSession.test(l) || r.persistCue.test(l)) {
    return SESSION_ONLY.test(l) ? { role: 'allow_session' } : r.allowSession.test(l) ? { role: 'allow_session', held: 'persists' } : { held: 'persists' };
  }
  if (r.mode.test(l)) return { held: 'mode' };
  if (r.allowOnce.test(l)) return { role: 'allow_once' };
  if (r.deny.test(l)) return { role: 'deny' };
  return {};
}

interface ScreenGrammar {
  kind: ScreenKind;
  optionRe: RegExp;
  promptLine: RegExp;
  working?: (lines: string[]) => boolean;
  statusLine?: RegExp;
  dialogFooter?: RegExp;
  historyStop?: RegExp;
  overlayLine?: RegExp;
  pickerTitle?: RegExp;
  titleCue?: RegExp;
  headerAboveRule?: boolean;
  allowRuleBetweenOptions?: boolean;
  requireCueOnAsciiCursor?: boolean;
  requireFooterOrPromptCue?: boolean;
  fileCue: RegExp;
  elevatedCue?: RegExp;
  classifyOption: (label: string, subject: string) => OptionClass;
  computeDenyKey: (ctx: { permission: boolean; trust: boolean; explicitDenyFallback: boolean; rest: string[]; options: MenuOption[] }) => 'escape' | 'option';
}

const GRAMMARS: Record<Exclude<ScreenKind, NativeKind>, ScreenGrammar> = {
  'claude-code': {
    kind: 'claude-code',
    optionRe: /^(\s*)(❯\s*)?(\d)[.)]\s+(\S.*?)\s*$/,
    promptLine: PROMPT,
    working: (lines) => lines.some(line => CLAUDE_WORKING.test(line)),
    dialogFooter: /\b(?:Esc to cancel|Enter to confirm|Enter to select)\b/i,
    allowRuleBetweenOptions: true,
    fileCue: CLAUDE_FILE,
    elevatedCue: /\boutside (?:the )?(?:project|workspace)\b/i,
    classifyOption: (label, subject) => {
      const l = label.replace(/\s*\((esc|shift\+tab|tab)\)\s*$/i, '').trim();
      if (FREE_TEXT.test(l)) return { held: 'free_text' };
      if (/\bexit plan mode\?/i.test(subject)) {
        if (MODE_BROADEN.test(l) || MODE.test(l)) return { held: 'mode' };
        if (/^yes,\s*(?:and\s+)?(?:switch to default\s*\(ask each time\)|manually approve\b)/i.test(l)) return { role: 'allow_once' };
        if (ALLOW_SESSION.test(l)) return SESSION_ONLY.test(l) ? { role: 'allow_session' } : { role: 'allow_session', held: 'persists' };
        return DENY.test(l) ? { role: 'deny' } : {};
      }
      if (MODE_BROADEN.test(l)) return { held: 'mode' };
      if (ALLOW_ONCE.test(l)) return { role: 'allow_once' };
      if (ALLOW_SESSION.test(l)) return SESSION_ONLY.test(l) ? { role: 'allow_session' } : { role: 'allow_session', held: 'persists' };
      if ((YES_AND.test(l) && MODE.test(l)) || MODE.test(l)) return { held: 'mode' };
      return DENY.test(l) ? { role: 'deny' } : {};
    },
    computeDenyKey: () => 'escape',
  },
  agy: {
    kind: 'agy',
    optionRe: /^(\s*)([>❯]\s*)?(\d)[.)]\s+(\S.*?)\s*$/,
    promptLine: PROMPT,
    dialogFooter: AGY_DIALOG_FOOTER,
    headerAboveRule: true,
    requireCueOnAsciiCursor: true,
    titleCue: AGY_PROMPT_QUESTION,
    fileCue: AGY_WRITE_FILE,
    elevatedCue: AGY_ELEVATED,
    classifyOption: (label) =>
      classifyByRules(label, { suffixRe: /\s*\((esc|shift\+tab|tab)\)\s*$/i, freeText: AGY_FREE_TEXT, alwaysDeny: AGY_ALWAYS_DENY, allowSession: AGY_ALLOW_ALWAYS, persistCue: AGY_PERSIST_CUE, mode: MODE, modeBroaden: MODE_BROADEN, allowOnce: AGY_ALLOW_ONCE, deny: AGY_DENY }),
    computeDenyKey: ({ permission, trust, explicitDenyFallback }) => (permission || trust || explicitDenyFallback ? 'option' : 'escape'),
  },
  codex: {
    kind: 'codex',
    optionRe: /^(\s*)([›>❯]\s*)?(\d)[.)]\s+(\S.*?)\s*$/,
    promptLine: CODEX_PROMPT,
    working: hasCodexWorking,
    statusLine: CODEX_STATUS,
    dialogFooter: CODEX_DIALOG_FOOTER,
    historyStop: CODEX_HISTORY_STOP,
    overlayLine: CODEX_OVERLAY,
    pickerTitle: CODEX_PICKER_TITLE,
    titleCue: CODEX_PROMPT_TITLE,
    requireFooterOrPromptCue: true,
    fileCue: CODEX_FILE,
    elevatedCue: CODEX_ELEVATED,
    classifyOption: (label) =>
      classifyByRules(label, { suffixRe: /\s*\((?:y|p|a|n|esc|shift\+tab|tab)\)\s*$/i, freeText: CODEX_FREE_TEXT, alwaysDeny: CODEX_ALWAYS_DENY, allowSession: CODEX_ALLOW_SESSION, persistCue: CODEX_PERSIST_CUE, mode: CODEX_MODE, modeBroaden: CODEX_MODE_BROADEN, allowOnce: CODEX_ALLOW_ONCE, deny: DENY }),
    computeDenyKey: ({ permission, trust, rest, options }) =>
      trust ? 'option' : permission && !(rest.some((l) => /\besc\b/i.test(l)) || options.some((o) => /\(esc\)\s*$/i.test(o.label))) ? 'option' : 'escape',
  },
};

const inner = (l: string): string => SIDE.exec(l)?.[1]?.replace(/\s+$/, '') ?? l;

const CLAUDE_AUTOBLOCK_COUNTDOWN =
  /(Claude Code will automatically block this request in)\s+(?:\d+:\d{2}|about\s+\d+\s+(?:minute|second)s?)(?:,\s*to\s+avoid\s+holding\s+up\s+an\s+unattended\s+session)?/gi;

function menuFingerprint(kind: PaneMenu['kind'], header: string | undefined, title: string, preview: string | undefined, options: readonly MenuOption[], claudeChat = false, writable = false): string {
  const stablePreview = preview ? preview.replace(CLAUDE_AUTOBLOCK_COUNTDOWN, '$1<countdown>') : '';
  return createHash('sha256')
    .update(JSON.stringify([kind, header ?? '', title, stablePreview, options.map((o) => [o.n, o.label, o.description ?? ''])]))
    .update(writable ? 'claude-write' : claudeChat ? 'claude-chat' : '')
    .digest('hex')
    .slice(0, 16);
}

function canonicalPath(p: string): string {
  const abs = path.resolve(p);
  let cur = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function isPathOutsideCwd(rawPath: string, cwd?: string): boolean {
  const t = rawPath.trim();
  if (!t) return false;
  if (!cwd) return t === '..' || t.startsWith('../') || t.startsWith('..\\');
  const home = process.env.HOME;
  if ((t === '~' || t.startsWith('~/')) && !home) return true;
  const expanded = t === '~' || t.startsWith('~/') ? path.join(home!, t.slice(2)) : t;
  const base = canonicalPath(cwd);
  const resolved = canonicalPath(path.resolve(base, expanded));
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return resolved !== base && !resolved.startsWith(prefix);
}

function extractCandidatePaths(target: PaneMenu['target'], preview: string | undefined): string[] {
  if (!preview) return [];
  const out: string[] = [];
  let seenFence = false;
  for (const rawLine of preview.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (FENCE.test(line)) {
      seenFence = true;
      continue;
    }
    const m = /^Destination:\s*(.+)$/i.exec(line) ?? /^(?:Read|Edit|Write|Create|Delete|MultiEdit)\(([^)]+)\)$/.exec(line) ?? /^(?:Read|Edit|Write|Create|Delete):\s*(.+)$/i.exec(line);
    if (m) {
      out.push(m[1]!.trim());
      continue;
    }
    if (target === 'file' && !seenFence && !out.length) {
      const stripped = line.replace(/\s+[+-]\d+(?:\s+[+-]\d+)?$/, '').trim();
      if (/^(?:\/|\.{1,2}\/|~\/|\S+\/\S+)/.test(stripped) && !/^https?:\/\//i.test(stripped)) out.push(stripped);
    }
  }
  return out;
}

function collectAbove(raw: string[], lines: string[], endIdx: number, kind: ScreenKind, limit = 18): { above: string[]; ruleAt: number } {
  const above: string[] = [];
  let ruleAt = -1;
  for (let i = endIdx - 1; i >= Math.max(0, endIdx - limit); i -= 1) {
    if (isTopRule(raw[i]!) || BORDER.test(raw[i]!) || (kind === 'codex' && CODEX_HISTORY_STOP.test(lines[i]!))) {
      if (isTopRule(raw[i]!) || BORDER.test(raw[i]!)) ruleAt = i;
      break;
    }
    const trimmed = lines[i]!.trim();
    if (trimmed !== '' && isArtLine(trimmed)) continue;
    above.unshift(trimmed);
  }
  while (above.length && above[0] === '') above.shift();
  while (above.length && above[above.length - 1] === '') above.pop();
  return { above, ruleAt };
}

const ADD_DIR_QUESTION_OPENER = /^(?:this session hasn'?t worked here before\b|is this a directory you created or one you trust\b|do you trust (?:this|the files in this) directory\b)/i;

function extractAddDirPath(above: readonly string[]): string | undefined {
  const hdrIdx = above.findIndex((l) => ADD_DIR_HEADER.test(l));
  if (hdrIdx < 0) return undefined;
  let i = hdrIdx + 1;
  while (i < above.length && above[i] === '') i += 1;
  if (i >= above.length) return undefined;
  const first = above[i]!;
  if (!/^(?:\/|~(?:\/|$))/.test(first) || first.includes('?')) return undefined;
  const parts = [first];
  for (let j = i + 1; j < above.length; j += 1) {
    const line = above[j]!;
    if (line === '') break;
    if (ADD_DIR_QUESTION_OPENER.test(line)) break;
    // Fail closed if an unexpected question line runs directly into the path paragraph.
    if (line.includes('?')) return undefined;
    parts.push(line);
  }
  const joined = parts.join('').trim();
  if (!joined || /[\r\n\t\x00-\x1f]/.test(joined)) return undefined;
  return /^(?:\/|~(?:\/|$))/.test(joined) ? joined : undefined;
}

function detectPromptClass(
  header: string | undefined,
  title: string,
  preview: string | undefined,
  options: readonly MenuOption[],
  footerText = '',
  above?: readonly string[],
): { promptClass?: PromptClass; trust?: boolean; trustDir?: string; elevated?: boolean } {
  // Never scan `preview` for login/bypass/api-key cues so a file diff or bash command preview cannot hijack a permission card.
  const heading = [header ?? '', title].join('\n').replace(/\s+/g, ' ');
  if (LOGIN_CUE.test(heading) || options.some((o) => LOGIN_OPTION.test(o.label))) return { promptClass: 'login' };
  if (BYPASS_CUE.test(heading)) return { promptClass: 'bypass_warning', elevated: true };
  if (API_KEY_CUE.test(heading)) return { promptClass: 'api_key', elevated: true };
  // Trusted hooks run outside the sandbox (Codex says so on the screen): the card is elevated.
  if ((HOOKS_CUE.test(header ?? '') || HOOKS_CUE.test(title)) && options.some((o) => HOOKS_TRUST_ALL.test(o.label))) return { promptClass: 'hooks', elevated: true };
  if (isAddDirTrustContent(header, title, preview, options, above)) {
    const trustDir = above ? extractAddDirPath(above) : undefined;
    return { promptClass: 'add_dir', trust: true, ...(trustDir ? { trustDir } : {}) };
  }
  if (isTrustContent(header, title, preview, options, above)) return { promptClass: 'trust', trust: true };
  if (/^\s*Syntax theme:/i.test(footerText) || /\bchoose the text style that looks best\b/i.test(title)) return { promptClass: 'cosmetic' };
  return {};
}

/** The menu at the bottom of the screen for `kind`, when there surely is one; else undefined. */
export function readMenu(kind: ScreenKind, text: string, opts?: ReadMenuOptions): PaneMenu | undefined {
  if (kind === 'opencode') return openCodeMenu(text);
  if (kind === 'gemini') return geminiMenu(text);
  if (nativeKind(kind)) return;
  if (kind === 'agy') return readAgyMenu(text, opts);
  if (kind === 'codex') return readCodexMenu(text, opts);
  return readClaudeMenu(text, opts);
}

export const readClaudeMenu = (text: string, opts?: ReadMenuOptions): ClaudeMenu | undefined => readHarnessMenu(GRAMMARS['claude-code'], claudeMainText(text), opts);
export const readAgyMenu = (text: string, opts?: ReadMenuOptions): PaneMenu | undefined => (isFeedbackPrompt('agy', text) ? undefined : readHarnessMenu(GRAMMARS.agy, text, opts));
export function readCodexMenu(text: string, opts?: ReadMenuOptions): PaneMenu | undefined {
  const lines = tailLines(text).lines.map(line => line.trim()).filter(Boolean);
  const headerAt = lines.findLastIndex(line => /^Question \d+\/\d+\b/.test(line));
  if (headerAt >= 0 && /\benter to submit (?:answer|all)\b/.test(lines.at(-1) ?? '')) {
    const header = lines[headerAt]!;
    if (lines.at(-2) === '› Type your answer (optional)') {
      const title = lines.slice(headerAt + 1, -2).join(' ');
      if (!title || title.includes('›')) return undefined;
      return { kind: 'question', header, title, options: [], cursor: 0, codexWriteIn: 0, denyKey: 'escape', fp: menuFingerprint('question', header, title, undefined, []) };
    }
    const menu = readHarnessMenu(GRAMMARS.codex, text, opts);
    const other = menu?.options.find(option => option.held === 'free_text' && /^None of the above\b/.test(option.label));
    if (menu?.kind === 'question' && menu.header === header && other && lines.at(-1)?.startsWith('tab to add notes')) menu.codexWriteIn = other.n;
    return menu;
  }
  return readHarnessMenu(GRAMMARS.codex, text, opts);
}

function readHarnessMenu(grammar: ScreenGrammar, text: string, opts?: ReadMenuOptions): PaneMenu | undefined {
  const { raw: ansiRaw, lines: raw } = tailLines(text);
  if (!raw.length) return undefined;
  const lines = raw.map(inner);
  return (
    readNumberedMenu(raw, lines, grammar, opts) ??
    readUnnumberedMenu(raw, lines, grammar.kind) ??
    (grammar.kind === 'agy' ? readAgyStartNotice(lines) : undefined) ??
    readContinuePrompt(ansiRaw, raw, lines, grammar.kind)
  );
}

function extractTitleHeaderPreview(
  above: string[],
  grammar: ScreenGrammar,
  aboveRuleHeader?: string,
): { header: string | undefined; title: string; preview: string | undefined } {
  const promptIdx = grammar.titleCue && !grammar.headerAboveRule ? above.findIndex((l) => grammar.titleCue!.test(l)) : -1;
  if (promptIdx >= 0) {
    const matched = above[promptIdx]!;
    const before = above.slice(0, promptIdx).filter((l) => l !== '');
    const after = above.slice(promptIdx + 1).filter((l) => l !== '');
    if (/^Question\s+\d+\/\d+/i.test(matched) && after.length > 0) {
      return { header: matched, title: after[0]!, preview: [...before, ...after.slice(1)].join('\n').trim() || undefined };
    }
    if (/^Trust this folder\?\s+\S/i.test(matched)) {
      const splitAt = matched.indexOf('?') + 1;
      return {
        header: before[0] || undefined,
        title: matched.slice(0, splitAt).trim(),
        preview: [...before.slice(1), matched.slice(splitAt).trim(), ...after].filter(Boolean).join('\n').trim() || undefined,
      };
    }
    const headerIdx = before.findIndex((l) => !/^\d+\s+[+-]/.test(l) && !/^\+\s*Show details$/i.test(l));
    const header = headerIdx >= 0 ? before[headerIdx] : undefined;
    const beforeRest = headerIdx >= 0 ? [...before.slice(0, headerIdx), ...before.slice(headerIdx + 1)] : before;
    return { header, title: matched, preview: [...beforeRest, ...after].join('\n').replace(/\n{3,}/g, '\n\n').trim() || undefined };
  }
  if (aboveRuleHeader !== undefined) {
    return { header: aboveRuleHeader, title: above[above.length - 1]!, preview: above.slice(0, -1).join('\n').replace(/\n{3,}/g, '\n\n').trim() || undefined };
  }
  let qIdx = above.findLastIndex((l) => /\?\s*$/.test(l) || (l.includes('?') && !/^https?:\/\//i.test(l)));
  if (qIdx < 0) qIdx = above.length - 1;
  // A question longer than the terminal is wide wraps: the lines of its paragraph after the one with the "?" are the
  // rest of it, not something said under it (#OV-5).
  const end = wrappedEnd(above, qIdx);
  const before = above.slice(0, qIdx).filter((l) => l !== '');
  const after = above.slice(end + 1).filter((l) => l !== '');
  const title = above.slice(qIdx, end + 1).join(' ').replace(/\s+/g, ' ').trim();
  return { header: before[0] || undefined, title, preview: [...before.slice(1), ...after].join('\n').replace(/\n{3,}/g, '\n\n').trim() || undefined };
}

/** The last line of the paragraph a question starts on, when the question wraps: while a line does not end a sentence
 *  and the next is not blank, the next goes on with it. At most four lines more, and never a table or list row. */
function wrappedEnd(above: readonly string[], q: number): number {
  let end = q;
  while (
    end + 1 < above.length &&
    end - q < 4 &&
    !/[?？.。!！:：]\s*$/.test(above[end]!) &&
    above[end + 1]!.trim() !== '' &&
    !/^\s*(?:[|│]|[-*•]\s|\d+[.)]\s)/.test(above[end + 1]!)
  ) {
    end += 1;
  }
  return end;
}

function readNumberedMenu(raw: string[], lines: string[], grammar: ScreenGrammar, opts?: ReadMenuOptions): PaneMenu | undefined {
  let last = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 17); i -= 1) {
    if (grammar.optionRe.test(lines[i]!)) {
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
    const m = grammar.optionRe.exec(l);
    if (m) {
      const n = Number(m[3]);
      if (n !== (found.length ? found[found.length - 1]!.n - 1 : n)) return undefined;
      found.push({ i, n, label: m[4]!, cursor: m[2] !== undefined, ...(m[2] ? { glyph: m[2].trim() } : {}), col: l.length - l.trimStart().length + (m[2]?.length ?? 0) + 3, desc: pending.reverse() });
      pending = [];
      blanks = 0;
      if (n === 1) break;
      continue;
    }
    if (l.trim() === '') {
      if (++blanks > 1) return undefined;
      continue;
    }
    if (grammar.allowRuleBetweenOptions && found.length > 0 && pending.length === 0 && RULE.test(raw[i]!)) {
      blanks = 0;
      continue;
    }
    blanks = 0;
    if (!found.length || l.length - l.trimStart().length < 3) return undefined;
    pending.push(l.trim());
  }
  if (!found.length || found[found.length - 1]!.n !== 1) return undefined;
  const optsList = found.reverse();
  const cursors = optsList.filter((o) => o.cursor);
  if (optsList.length < 2 || optsList.length > 9 || cursors.length !== 1 || optsList.some((o) => CHECKBOX.test(o.label))) return undefined;

  const lastCol = optsList[optsList.length - 1]!.col;
  const below = lines.slice(last + 1);
  let k = 0;
  const lastDesc: string[] = [];
  while (k < below.length && below[k]!.trim() !== '' && below[k]!.length - below[k]!.trimStart().length >= lastCol - 1 && !BORDER.test(raw[last + 1 + k]!) && !(grammar.dialogFooter?.test(below[k]!) ?? false)) {
    lastDesc.push(below[k++]!.trim());
  }
  const rest = below.slice(k).filter((l, j) => l.trim() !== '' && !BORDER.test(raw[last + 1 + k + j]!));
  if (rest.length > 4) return undefined;
  if (below.some((l, j) => isTopRule(raw[last + 1 + j]!) || grammar.promptLine.test(l) || FOOTER.test(l) || (grammar.statusLine?.test(l) ?? false))) return undefined;
  optsList[optsList.length - 1]!.desc = lastDesc;

  const firstOpt = optsList[0]!.i;
  let t = firstOpt - 1;
  while (t >= 0 && lines[t]!.trim() === '') t -= 1;
  if (t < 0 || isTopRule(raw[t]!) || BORDER.test(raw[t]!)) return undefined;
  if (grammar.working?.(lines.slice(t).filter(line => !grammar.dialogFooter?.test(line)))) return undefined;

  const { above, ruleAt } = collectAbove(raw, lines, firstOpt, grammar.kind, 20);
  if (!above.length) return undefined;

  let aboveRuleHeader: string | undefined;
  if (grammar.headerAboveRule && ruleAt > 0) {
    let h = ruleAt - 1;
    while (h >= Math.max(0, ruleAt - 2) && lines[h]!.trim() === '') h -= 1;
    const candidate = h >= 0 ? lines[h]!.trim() : '';
    if (candidate && candidate.length <= 60 && !/^[●○▸>…?│─]/.test(candidate) && !isTopRule(raw[h]!) && !isArtLine(candidate)) aboveRuleHeader = candidate;
  }
  if (grammar.overlayLine && (above.some((l) => grammar.pickerTitle?.test(l) || grammar.overlayLine!.test(l)) || rest.some((l) => grammar.overlayLine!.test(l)))) return undefined;

  const { header, title, preview } = extractTitleHeaderPreview(above, grammar, aboveRuleHeader);
  const options: MenuOption[] = optsList.map((o) => ({ n: o.n, label: o.label, ...(o.desc.length ? { description: o.desc.join(' ') } : {}) }));
  const cursor = cursors[0]!.n;
  const special = detectPromptClass(header, title, preview, options, rest.join(' '), above);
  const trust = special.trust === true;

  const hasFooter = grammar.dialogFooter ? rest.some((l) => grammar.dialogFooter!.test(l)) : false;
  const hasPromptCue =
    (grammar.titleCue ? grammar.titleCue.test(title) || grammar.titleCue.test(header ?? '') || above.some((l) => grammar.titleCue!.test(l)) : false) ||
    (aboveRuleHeader !== undefined && title.endsWith('?')) ||
    special.promptClass === 'login';
  if (grammar.requireCueOnAsciiCursor && cursors[0]!.glyph === '>' && !hasFooter && !hasPromptCue) return undefined;
  if (grammar.requireFooterOrPromptCue && !hasFooter && !hasPromptCue) return undefined;

  const subject = [header ?? '', title].join('\n');
  const fullText = [header ?? '', title, preview ?? ''].join('\n');
  const classes = options.map((o) => grammar.classifyOption(o.label, subject));
  const activeCount = (r: MenuRole) => classes.filter((c) => c.role === r && !c.held).length;
  const permission = !special.promptClass && classes.every((c) => c.role !== undefined || c.held !== undefined) && activeCount('allow_once') === 1 && activeCount('allow_session') <= 1 && activeCount('deny') === 1;
  const explicitDenyFallback = grammar.kind === 'agy' && !permission && !trust && !rest.some((l) => /\besc\s+Skip\b/i.test(l)) && activeCount('deny') === 1;

  options.forEach((o, i) => {
    const c = classes[i]!;
    if (permission) {
      if (c.role) o.role = c.role;
      if (c.held) o.held = c.held;
    } else if (special.promptClass !== 'login') {
      if (c.held) o.held = c.held;
      if (trust && TRUST_NO.test(o.label)) o.role = 'deny';
      else if (explicitDenyFallback && c.role === 'deny') o.role = 'deny';
    }
  });

  const kind = permission ? 'permission' : 'question';
  const target: PaneMenu['target'] = !permission
    ? undefined
    : grammar.fileCue.test(subject)
      ? 'file'
      : COMMAND_CUE.test(subject)
        ? 'command'
        : URL_CUE.test(subject) || /^(?:WebFetch|WebSearch|Fetch)\(/im.test(preview ?? '')
          ? 'url'
          : 'tool';
  const network = permission && (target === 'url' || NETWORK_CUE.test(subject) || /^(?:Network access:|WebFetch\(|WebSearch\()/im.test(preview ?? '')) ? true : undefined;
  const outsidePath = permission ? extractCandidatePaths(target, preview).some((p) => isPathOutsideCwd(p, opts?.cwd)) : false;
  const elevated = special.elevated || (permission && ((grammar.elevatedCue?.test(fullText) ?? false) || outsidePath)) ? true : undefined;
  const denyKey = grammar.computeDenyKey({ permission, trust, explicitDenyFallback, rest, options });
  // AskUserQuestion's separated final action declines the question and asks for clarification.
  // Keep lookalikes held, and invalidate the card if the action disappears during navigation.
  const action = options.at(-1)!;
  const claudeChat = grammar.kind === 'claude-code' && !permission && !trust && !special.promptClass &&
    action.label === 'Chat about this' && !action.description && RULE.test(raw[last - 1]!) &&
    options.at(-2)?.label === 'Type something.' && hasFooter;
  if (claudeChat) delete action.held;
  // A filled field replaces the placeholder in-place. Never advertise a draft as a choice.
  const field = options.at(-2)!;
  const single = grammar.kind === 'claude-code' && kind === 'question' && !trust && !special.promptClass &&
    /^☐ [^☐☑]+$/.test(header ?? '') && options.length >= 4 && action.label === 'Chat about this' &&
    RULE.test(raw[last - 1]!) && rest.length === 1 &&
    /^Enter to select · ↑\/↓ to navigate · (?:ctrl\+g to edit in Vim · )?Esc to cancel$/.test(rest[0]!.trim());
  if (single && field.label !== 'Type something.') return undefined;
  const writable = single && claudeChat && !field.description && field.held === 'free_text' &&
    optsList.at(-2)!.i === last - 2 && options.slice(0, -2).every(o => !o.held);
  const fp = menuFingerprint(kind, header, title, preview, options, claudeChat, writable);

  return {
    kind,
    ...(target ? { target } : {}),
    ...(trust ? { trust: true } : {}),
    ...(special.trustDir ? { trustDir: special.trustDir } : {}),
    ...(special.promptClass ? { promptClass: special.promptClass } : {}),
    ...(elevated ? { elevated: true } : {}),
    ...(network ? { network: true } : {}),
    ...(writable ? { claudeWriteIn: field.n } : {}),
    ...(grammar.kind !== 'claude-code' ? { denyKey } : {}),
    ...(header ? { header } : {}),
    title,
    ...(preview ? { preview } : {}),
    options,
    cursor,
    fp,
  };
}

/** Unnumbered arrow-key list across all 3 harnesses (checkmark offset, fenced preview blocks, theme/bypass/api-key/trust). */
function readUnnumberedMenu(raw: string[], lines: string[], kind: ScreenKind): PaneMenu | undefined {
  if (nativeKind(kind)) return;
  const isConfirmFooter = (l: string): boolean =>
    kind === 'agy'
      ? AGY_CONFIRM_FOOTER.test(l)
      : kind === 'codex'
        ? /\b(?:press )?(?:enter|return)\s+to\s+(?:confirm|continue|select|submit)\b/i.test(l)
        : /\benter to confirm\b|^\s*Syntax theme:.*\bctrl\+t\b/i.test(l);
  let footerStart = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 5); i -= 1) {
    if (isConfirmFooter(lines[i]!)) {
      footerStart = i;
      break;
    }
  }
  if (footerStart <= 0) return undefined;
  if (lines.slice(Math.max(0, footerStart - 2)).some((l) => FOOTER.test(l) || CLAUDE_WORKING.test(l) || (kind === 'codex' && CODEX_STATUS.test(l)))) return undefined;

  let optScanEnd = footerStart - 1;
  while (optScanEnd >= 0 && lines[optScanEnd]!.trim() === '') optScanEnd -= 1;
  let fencePreview: string[] | undefined;
  if (optScanEnd >= 2 && FENCE.test(lines[optScanEnd]!)) {
    let openFence = -1;
    for (let i = optScanEnd - 1; i >= Math.max(0, optScanEnd - 14); i -= 1) {
      if (FENCE.test(lines[i]!)) {
        openFence = i;
        break;
      }
    }
    if (openFence < 0) return undefined;
    fencePreview = lines.slice(openFence + 1, optScanEnd).map((l) => l.trim()).filter(Boolean);
    optScanEnd = openFence - 1;
    while (optScanEnd >= 0 && lines[optScanEnd]!.trim() === '') optScanEnd -= 1;
  }

  const cursorRe = kind === 'claude-code' ? /^(\s*❯\s+(?:[✔✓]\s+)?)(\S.*?)\s*$/ : /^(\s*[>❯›]\s+(?:[✔✓]\s+)?)(\S.*?)\s*$/;
  const numberedLabel = /^\d+[.)]\s/;
  let cur = -1;
  let indent = 0;
  for (let i = optScanEnd; i >= Math.max(0, optScanEnd - 16); i -= 1) {
    const m = cursorRe.exec(lines[i]!);
    if (m) {
      if (CHECKBOX.test(m[2]!) || numberedLabel.test(m[2]!)) return undefined;
      cur = i;
      indent = m[1]!.length;
      break;
    }
  }
  if (cur < 0) return undefined;

  const parseSibling = (l: string): string | undefined => {
    if (l.trim() === '' || RULE.test(l) || BORDER.test(l) || FENCE.test(l) || AGY_DIALOG_FOOTER.test(l) || isConfirmFooter(l) || cursorRe.test(l)) return undefined;
    const cm = /^(\s*[✔✓]\s+)(\S.*?)\s*$/.exec(l);
    const lead = cm ? cm[1]!.length : l.length - l.trimStart().length;
    const label = cm ? cm[2]! : l.trim();
    return lead === indent && !CHECKBOX.test(label) && !numberedLabel.test(label) ? label : undefined;
  };
  let first = cur;
  let last = cur;
  while (first - 1 >= 0 && parseSibling(lines[first - 1]!) !== undefined) first -= 1;
  while (last + 1 <= optScanEnd && parseSibling(lines[last + 1]!) !== undefined) last += 1;
  if (last - first + 1 < 2 || last - first + 1 > 9) return undefined;
  for (let i = last + 1; i <= optScanEnd; i += 1) if (lines[i]!.trim() !== '') return undefined;

  const options: MenuOption[] = [];
  for (let i = first; i <= last; i += 1) {
    options.push({ n: i - first + 1, label: i === cur ? cursorRe.exec(lines[i]!)![2]!.trim() : parseSibling(lines[i]!)! });
  }
  const { above } = collectAbove(raw, lines, first, kind, 20);
  if (!above.length) return undefined;
  if (kind === 'codex') {
    const footerSlice = lines.slice(footerStart);
    if (above.some((l) => CODEX_PICKER_TITLE.test(l) || CODEX_OVERLAY.test(l)) || footerSlice.some((l) => CODEX_OVERLAY.test(l))) return undefined;
    if (hasCodexWorking(lines.slice(first).filter(line => !CODEX_DIALOG_FOOTER.test(line)))) return undefined;
  }

  let qIdx = above.findLastIndex((l) => l.includes('?') && !/^https?:\/\//i.test(l));
  if (qIdx < 0) qIdx = above.findIndex((l) => /^(?:WARNING:|Choose\b|Select\b)/i.test(l));
  if (qIdx < 0 && /^https?:\/\//i.test(above[above.length - 1]!)) qIdx = above.findIndex((l) => !/^https?:\/\//i.test(l));
  if (qIdx < 0) qIdx = above.length - 1;

  const title = above[qIdx]!;
  const before = above.slice(0, qIdx).filter((l) => l !== '');
  const after = above.slice(qIdx + 1).filter((l) => l !== '');
  const header = before[0] || undefined;
  const preview = [...before.slice(1), ...after, ...(fencePreview ?? [])].join('\n').trim() || undefined;
  const special = detectPromptClass(header, title, preview, options, lines[footerStart]!, above);
  const trust = special.trust === true;
  const subject = [header ?? '', title].join('\n');
  options.forEach((o) => {
    if (special.promptClass !== 'login') {
      const held = GRAMMARS[kind].classifyOption(o.label, subject).held;
      if (held) o.held = held;
      if (trust && TRUST_NO.test(o.label)) o.role = 'deny';
    }
  });
  const denyKey: 'escape' | 'option' = kind === 'agy' && trust ? 'option' : 'escape';
  const fp = menuFingerprint('question', header, title, preview, options);
  return {
    kind: 'question',
    ...(trust ? { trust: true } : {}),
    ...(special.trustDir ? { trustDir: special.trustDir } : {}),
    ...(special.promptClass ? { promptClass: special.promptClass } : {}),
    ...(special.elevated ? { elevated: true } : {}),
    denyKey,
    ...(header ? { header } : {}),
    title,
    ...(preview ? { preview } : {}),
    options,
    cursor: cur - first + 1,
    fp,
  };
}

/** Antigravity CLI dismiss-only startup notice (`esc to dismiss` bordered notice above the idle box). */
function readAgyStartNotice(lines: string[]): PaneMenu | undefined {
  const dismissIdx = lines.findLastIndex((l) => AGY_START_NOTICE.test(l));
  if (dismissIdx <= 0 || dismissIdx < Math.max(0, lines.length - FOOTER_MAX - 9)) return undefined;
  const body: string[] = [];
  for (let i = dismissIdx - 1; i >= Math.max(0, dismissIdx - 10); i -= 1) {
    const m = AGY_NOTICE_LINE.exec(lines[i]!);
    if (!m) break;
    const content = m[1]!.trim();
    if (content) body.unshift(content);
  }
  if (!body.length) return undefined;
  const title = body[0]!;
  const preview = body.slice(1).join('\n').trim() || undefined;
  return { kind: 'question', denyKey: 'escape', title, ...(preview ? { preview } : {}), options: [], cursor: 0, fp: menuFingerprint('question', undefined, title, preview, []) };
}

/** Shared informational continue prompt (`Press Enter to continue…` with no menu, idle box, or login/auth cues). */
function readContinuePrompt(ansiRaw: string[], raw: string[], lines: string[], kind: ScreenKind): PaneMenu | undefined {
  let contIdx = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 5); i -= 1) {
    if (CONTINUE_LINE.test(lines[i]!)) {
      contIdx = i;
      break;
    }
  }
  if (contIdx < 0 || lines.slice(contIdx + 1).filter((l) => l.trim() !== '').length > 1) return undefined;
  if (findBox(lines) !== undefined || findCodexBox(ansiRaw, raw) !== undefined) return undefined;
  if (hasCodexWorking(lines)) return undefined;
  if (
    lines.some(
      (l) =>
        /^\s*[│ ]*[>❯›]\s*\d+[.)]\s/.test(l) ||
        /^\s*[│ ]*[❯›]\s+\S/.test(l) ||
        FOOTER.test(l) ||
        CLAUDE_WORKING.test(l) ||
        CODEX_STATUS.test(l) ||
        CODEX_FOOTER.test(l) ||
        CODEX_OVERLAY.test(l) ||
        AGY_WORKING_FOOTER.test(l) ||
        AGY_SPINNER.test(l) ||
        AGY_DIALOG_FOOTER.test(l) ||
        AGY_PLACEHOLDER.test(l) ||
        CODEX_PLACEHOLDER.test(l) ||
        CHECKBOX.test(l.trim()) ||
        LOGIN_CUE.test(l) ||
        LOGIN_OPTION.test(l.trim()) ||
        BYPASS_CUE.test(l) ||
        API_KEY_CUE.test(l) ||
        /\b(?:oauth|device code|sign in|log\s*in|api key|credential|authenticate|token expired)\b/i.test(l),
    )
  ) {
    return undefined;
  }
  const { above } = collectAbove(raw, lines, contIdx, kind);
  const header = above[0] || undefined;
  const title = lines[contIdx]!.trim();
  const preview = above.slice(1).join('\n').replace(/\n{3,}/g, '\n\n').trim() || undefined;
  const cosmetic = above.some((l) => CONTINUE_COSMETIC_CUE.test(l));
  const options: MenuOption[] = [{ n: 1, label: 'Continue' }];
  return { kind: 'question', ...(cosmetic ? { promptClass: 'cosmetic' as const } : {}), allowDeny: false, ...(header ? { header } : {}), title, ...(preview ? { preview } : {}), options, cursor: 1, fp: menuFingerprint('question', header, title, preview, options) };
}

function isAddDirTrustContent(
  header: string | undefined,
  title: string,
  preview: string | undefined,
  options: readonly MenuOption[],
  above?: readonly string[],
): boolean {
  if (!header || !ADD_DIR_HEADER.test(header.trim())) return false;
  const joined = above ? above.join('\n') : [header, title, preview ?? ''].join('\n');
  const normalized = joined.replace(/\s+/g, ' ');
  if (LOGIN_CUE.test(normalized) || BYPASS_CUE.test(normalized) || API_KEY_CUE.test(normalized)) return false;
  return options.some((o) => ADD_DIR_YES.test(o.label)) && options.some((o) => TRUST_NO.test(o.label)) && ADD_DIR_QUESTION.test(normalized);
}

function isTrustContent(
  header: string | undefined,
  title: string,
  preview: string | undefined,
  options: readonly MenuOption[],
  above?: readonly string[],
): boolean {
  const joined = above ? above.join('\n') : [header ?? '', title, preview ?? ''].join('\n');
  const normalized = joined.replace(/\s+/g, ' ');
  if (LOGIN_CUE.test(normalized) || BYPASS_CUE.test(normalized) || API_KEY_CUE.test(normalized)) return false;
  // Never let an add-directory prompt fall through to workspace folder trust (which evaluates against `cwd`).
  if (/\badding a new directory\b/i.test(normalized)) return false;
  return options.some((o) => TRUST_YES.test(o.label)) && options.some((o) => TRUST_NO.test(o.label)) && TRUST_QUESTION.test(normalized);
}

/** Folder-trust confirmation at launch (`origin: "pane"`). */
export function readTrustMenu(kind: ScreenKind, text: string): { menu: PaneMenu; acceptOption: number } | undefined {
  const menu = readMenu(kind, text);
  const yes = menu?.promptClass === 'trust' ? menu.options.find((o) => TRUST_YES.test(o.label) && !o.held) : undefined;
  return menu && yes ? { menu, acceptOption: yes.n } : undefined;
}

/**
 * Bounded plain lines of an unrecognised prompt at the bottom of the screen, for the choiceless
 * "waiting in the terminal" request when a screen looks like a prompt (`dialog` or herdr `blocked`)
 * but `readMenu` does not recognise it. Never returns the feedback survey or an empty string.
 */
export function extractUnrecognizedPrompt(kind: ScreenKind, text: string): string | undefined {
  if (isFeedbackPrompt(kind, text)) return undefined;
  const { lines } = tailLines(kind === 'claude-code' ? claudeMainText(text) : text);
  if (!lines.length) return undefined;
  let start = Math.max(0, lines.length - 16);
  let foundRule = false;
  const floor = Math.max(0, lines.length - 24);
  for (let i = floor; i < lines.length; i += 1) {
    const l = lines[i]!;
    if ((isTopRule(l) || (/^\s*[╭┌]/.test(l) && BORDER.test(l))) && lines.slice(i + 1).some((x) => { const t = inner(x).trim(); return t !== '' && !isTopRule(x) && !BORDER.test(x); })) {
      start = i;
      foundRule = true;
      break;
    }
  }
  if (!foundRule && kind === 'codex') {
    for (let i = lines.length - 1; i >= floor; i -= 1) {
      if (/^(?:[•✗■]|\s{0,2}└)/.test(lines[i]!)) {
        if (i + 1 < lines.length) start = i + 1;
        break;
      }
    }
  }
  if (start > 0 && isTopRule(lines[start]!)) {
    const above = lines[start - 1]?.trim() ?? '';
    if (above && above.length <= 60 && !/^[●○▸>…?│─]/.test(above) && !isArtLine(above)) start -= 1;
  }
  const chunk = lines.slice(start).map((l) => inner(l).trim()).filter((l) => l !== '' && !isTopRule(l) && !BORDER.test(l) && !isArtLine(l));
  return chunk.length ? chunk.slice(-20).join('\n').slice(0, 2000).trim() || undefined : undefined;
}

/**
 * A line that asks the person something or tells them what to do, in the words of a harness's
 * prompts (any harness): a question, or an instruction such as a sign-in's "Visit … to continue".
 */
const ASKS =
  /(?:\?\s*$|？\s*$|^(?:Do you (?:want|trust)|Would you like|Allow\b|Run this command|Accept this file edit|Requesting permission for:|Question\s+\d+\/\d+:|Trust this folder|Press\b|Visit\b|Open\b|Go to\b|Paste\b|Sign in\b|Log in\b|Select\b|Choose\b|Pick\b|Type\b|Enter (?:your|the|a)\b))/i;
/** The person's own words echoed above a prompt (`> …`, `❯ …`, `› …`) and the harness's footers: never the question. */
const NOT_ASKED = /^(?:[>❯›]\s|.*\b(?:Navigate|esc to (?:cancel|interrupt|skip|dismiss)|for shortcuts|shift\+tab to cycle|Enter to (?:confirm|select)|tab Complete)\b)/i;
/** How long the question on a choiceless request may be. */
const QUESTION_MAX = 200;

/**
 * The question an unrecognised prompt asks, in words: the lowest line near the bottom of the screen
 * that asks something (`?`, or a harness's own prompt words), bounded to one short line. Undefined
 * when no line asks: the choiceless request then says only where to answer, never the screen's lines
 * (a working spinner, a completion list or a menu are not a question).
 */
export function promptQuestion(kind: ScreenKind, text: string): string | undefined {
  const chunk = extractUnrecognizedPrompt(kind, text);
  if (!chunk) return undefined;
  const lines = chunk
    .split('\n')
    .map((l) => l.replace(/^[\s│┃|•●○▸?]+/, '').replace(/\s+/g, ' ').trim())
    .filter((l) => l !== '' && !NOT_ASKED.test(l));
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const l = lines[i]!;
    if (!ASKS.test(l)) continue;
    return l.length > QUESTION_MAX ? `${l.slice(0, QUESTION_MAX - 1).trimEnd()}…` : l;
  }
  return undefined;
}
