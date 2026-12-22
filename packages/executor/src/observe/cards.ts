import type { PaneForm } from './pane-forms.js';
import { randomBytes } from 'node:crypto';
import { questionAnswer, questionCard } from '@agents-io/harness-codex';
import { answerGemini, geminiMenu } from './gemini-forms.js';
import { answerOpenCode, openCodeMenu } from './opencode-forms.js';
import { answerInEditor, confirmsNote, hasQuestionEditor, showsQuestions, type PaneQuestion } from './codex-questions.js';
import type { Decision, HarnessEvent } from '@agents-io/protocol';
import { shortenHome } from '../query.js';
import type { InputPane, PaneKey } from './pane.js';
import {
  claudeDraftCheck,
  extractUnrecognizedPrompt,
  isFeedbackPrompt,
  openCodeInterruptArmed,
  promptQuestion,
  readMenu,
  readScreen,
  SCREEN_LINES,
  type MenuHeld,
  type MenuOption,
  type MenuRole,
  type PaneMenu,
  type ScreenKind,
} from './screen.js';

/*
 * Menus as cards, and stop (docs/design/observe-only §6, §5.7, increment 5; herdr, Claude Code and
 * Antigravity CLI), for an adopted terminal agent and for a pane-hosted session alike
 * (docs/design/session-placement §5.6 step 3). Keys go only into the pane the session bound, each
 * one (OV-5):
 *
 *   - after a fresh read of the screen whose menu has the card's fingerprint (`readMenu`: what it
 *     shows but its cursor) and, for an arrow's next key, the cursor where that arrow put it;
 *   - while the pane still holds the bound agent (`InputPane.holds`: its process, its terminal under
 *     that pane id; PL-9);
 *   - journaled (fsync) under its command's `cid` before it is pressed (`r:<requestId>` for an
 *     answer, `i:<turnId>` for a stop): the runtime never runs a command again once one of its keys
 *     is journaled, so a restart never presses a key twice;
 *   - one at a time (`up`/`down` toward the chosen option, then `enter`; `escape` for stop and
 *     escape-denied menus). No digit: it chooses at once in Claude Code's menus, with no read before
 *     the confirming key.
 */

export interface CardsPace {
  readEveryMs: number;
  /** Two reads this far apart must show the same menu before its card opens. */
  stableMs: number;
  /** After an answer or a stop, the menu answered is not carded again for this long. */
  quietMs: number;
  /** Max time to wait for a terminal UI to redraw cursor movement after an arrow key (ms). Default 800. */
  keySettleMs?: number;
  /** Poll interval while waiting for cursor movement redraw (ms). Default 40. */
  keyPollMs?: number;
}

export const CARDS_PACE: CardsPace = { readEveryMs: 1000, stableMs: 300, quietMs: 2000, keySettleMs: 800, keyPollMs: 40 };

/** A card open now: its id, the menu's fingerprint, the turn it belongs to. */
export interface OpenCard {
  requestId: string;
  fp: string;
  turnId?: string;
}

export interface PaneCardsOptions {
  /** Which terminal UI's screen grammar to read (default `'claude-code'`). */
  kind?: ScreenKind;
  questions?: () => Map<string, PaneQuestion> | undefined;
  /** False until the owning session has reconciled the transcript and its terminal owner. */
  canReoffer?: () => boolean;
  requestTurn?: (requestId: string) => string | undefined;
  /** Catch up on replies and replacement calls before each editor action. */
  drainQuestions?: () => void;
  form?: () => PaneForm | undefined;
  /** The pane now; undefined: no read and no key now. */
  pane: () => InputPane | undefined;
  /** Journal a key (fsync) under its command's cid before it is pressed; throws: not pressed. Absent: nothing is ever pressed. */
  key: ((cid: string, key: PaneKey) => void) | undefined;
  emit: (events: HarnessEvent[]) => void;
  /** The request ids' stem (`m:<fileKey>`). */
  base: () => string;
  /** The turn a new card belongs to (the host's id where the native turn is a host turn). */
  turn: () => string | undefined;
  /** Current workspace directory for outside-workspace `file_change` detection and startup prompt context. */
  cwd?: () => string | undefined;
  /** True while the pane session is still at its startup screen before becoming ready. */
  isStartup?: () => boolean;
  /** How many tool results the transcript has shown (a card opened before one more is not the menu shown after it). */
  mark?: () => number | undefined;
  /** A command (`cid`) with a journaled key (a restart): its card is not kept. */
  keyed?: (cid: string) => boolean;
  /** Right before a card opens: the choiceless request is resolved. */
  beforeOpen?: () => void;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
  pace?: Partial<CardsPace>;
}

const coded = (code: string, message: string) => Object.assign(new Error(message), { code });

const ORDER: MenuRole[] = ['allow_once', 'allow_session', 'deny'];

/** How long a reopened session's card waits for a pane to read before it closes (the reopen's first scans). */
const RESTORE_WAIT_MS = 10_000;

/** `request.opened.heldOptions[].why`: the code a display words for an option only the terminal takes. */
const HELD_WHY: Record<MenuHeld, 'kept_beyond_session' | 'free_text' | 'permission_mode'> = {
  persists: 'kept_beyond_session',
  free_text: 'free_text',
  mode: 'permission_mode',
};

export const harnessLabel = (kind: ScreenKind): string => (kind === 'codex' ? 'Codex' : kind === 'agy' ? 'Antigravity' : kind === 'claude-code' ? 'Claude Code' : kind === 'opencode' ? 'OpenCode' : kind === 'gemini' ? 'Gemini' : kind);

const heldNote = (why: MenuHeld, kind: ScreenKind): string => {
  const name = harnessLabel(kind);
  if (why === 'persists') return `${name} keeps this rule in its settings beyond this session`;
  if (why === 'free_text') return `it opens ${name}'s own text field`;
  return `it changes ${name}'s permission mode`;
};

/** Whether `text` already names the working directory without matching `~` inside unrelated tokens like `~/.claude` or `~10s`. */
export function textNamesDir(text: string, realCwd: string, displayCwd: string): boolean {
  if (!text) return false;
  if (text.includes(realCwd)) return true;
  if (displayCwd !== '~') return text.includes(displayCwd);
  return /(?:^|[\s:(["'])~(?=$|[\s:,)\]"'])/.test(text);
}

/** The card of a menu (`request.opened`'s body), from what the screen shows. */
export function cardBody(
  requestId: string,
  menu: PaneMenu,
  where: string,
  kind: ScreenKind = 'claude-code',
  opts?: { cwd?: string; startup?: boolean },
): Extract<HarnessEvent['body'], { t: 'request.opened' }> {
  const name = harnessLabel(kind);
  if (menu.form) return { t: 'request.opened', requestId, kind: 'question',
    title: (name + ' · ' + menu.title).slice(0,500), risk:{}, questions:menu.form.questions, allowedDecisions:['answer','deny'], allowAlways:false, defaultDeny:false };
  const permission = menu.kind === 'permission';
  const offered = menu.options.filter((o) => !o.held);
  const roles = permission ? ORDER.filter((r) => offered.some((o) => o.role === r)) : [];
  // Options only the terminal takes go as data (`heldOptions`, a display words `why`), not as text in the preview.
  const held = menu.options.filter((o) => o.held && o.n !== menu.codexWriteIn && o.n !== menu.claudeWriteIn).map((o) => ({ label: o.label.slice(0, 200), why: HELD_WHY[o.held!] }));
  const baseAbout = [menu.header, menu.preview]
    .filter((x): x is string => !!x)
    .join('\n');
  const displayCwd = opts?.cwd ? shortenHome(opts.cwd) : undefined;
  const needsDir =
    opts?.cwd !== undefined &&
    displayCwd !== undefined &&
    (opts?.startup === true || menu.trust === true || menu.promptClass !== undefined) &&
    !textNamesDir(baseAbout, opts.cwd, displayCwd) &&
    !textNamesDir(menu.title, opts.cwd, displayCwd);
  const about = (needsDir ? [`Directory: ${displayCwd}`, baseAbout].filter(Boolean).join('\n') : baseAbout).slice(0, 4000);
  if (menu.promptClass === 'login') {
    return {
      t: 'request.opened',
      requestId,
      kind: 'question',
      title: `${name} needs you at the terminal in ${where}: ${menu.title}`.slice(0, 500),
      risk: {},
      ...(about ? { inputPreview: about } : {}),
      questions: [
        {
          id: 'menu',
          text: `${menu.title}\nSign in in its terminal, ${where}.`,
          ...(menu.header ? { header: menu.header.slice(0, 200) } : {}),
        },
      ],
      allowedDecisions: [],
      allowAlways: false,
      defaultDeny: false,
    };
  }
  const describe = (o: MenuOption): string | undefined =>
    o.role === 'allow_session'
      ? [o.description, menu.target === 'file' ? `for the rest of ${name}'s session: every edit, not only this one` : `for the rest of ${name}'s session`].filter(Boolean).join('; ')
      : o.description;
  const risk: { writes?: boolean; network?: boolean; elevated?: boolean } = {};
  if (permission) {
    if (menu.target === 'file') risk.writes = true;
    else if (menu.target === 'command') {
      risk.writes = true;
      risk.elevated = true;
    }
    if (menu.target === 'url' || menu.network) risk.network = true;
  } else if (menu.network) {
    risk.network = true;
  }
  if (menu.elevated) risk.elevated = true;
  const allowedDecisions = permission ? roles : offered.length || menu.codexWriteIn !== undefined ? (menu.allowDeny === false ? ['answer'] : ['answer', 'deny']) : menu.allowDeny === false ? [] : ['deny'];
  return {
    t: 'request.opened',
    requestId,
    kind: permission ? (menu.target === 'file' ? 'file_change' : 'tool_approval') : 'question',
    title: `${name} asks in ${where}: ${menu.title}`.slice(0, 500),
    risk,
    ...(about ? { inputPreview: about } : {}),
    ...(held.length ? { heldOptions: held } : {}),
    questions: [
      {
        // XM uses a singleton list for literal text and a string for a selected label.
        id: menu.claudeWriteIn ? 'claudeSingleSelect' : 'menu',
        text: menu.title,
        ...(menu.header ? { header: menu.header.slice(0, 200) } : {}),
        options: offered.map((o) => {
          const d = describe(o);
          return { label: o.label, ...(d ? { description: d } : {}) };
        }),
      },
    ],
    allowedDecisions,
    allowAlways: roles.includes('allow_session'),
    defaultDeny: permission,
  };
}

const heldError = (o: MenuOption, kind: ScreenKind) => coded('decision_unavailable', `"${o.label.slice(0, 80)}" is chosen in its terminal only (${heldNote(o.held!, kind)}); nothing was pressed`);

/** The option an answer names: its digit, else its label (case aside, unique). */
export function optionOf(menu: PaneMenu, decision: Decision, kind: ScreenKind = 'claude-code'): number | 'escape' {
  if (menu.promptClass === 'login') {
    throw coded('decision_unavailable', 'login must be completed in its terminal; nothing was pressed');
  }
  switch (decision.kind) {
    case 'deny': {
      if (menu.allowDeny === false) {
        throw coded('decision_unavailable', 'this prompt has no cancel/deny option; nothing was pressed');
      }
      if (menu.denyKey === 'option') {
        const denyOpt = menu.options.find((x) => x.role === 'deny' && !x.held);
        if (denyOpt) return denyOpt.n;
      }
      // Menus without an explicit deny option (or Claude Code's menus) take Escape as No / cancel.
      return 'escape';
    }
    case 'allow_once':
    case 'allow_session': {
      const o = menu.kind === 'permission' ? menu.options.find((x) => x.role === decision.kind) : undefined;
      if (!o) throw coded('decision_unavailable', `this menu does not offer ${decision.kind === 'allow_once' ? 'allow once' : 'allow for the session'}; nothing was pressed`);
      if (o.held) throw heldError(o, kind);
      return o.n;
    }
    case 'answer': {
      const v = decision.answers.menu ?? Object.values(decision.answers)[0];
      const want = (Array.isArray(v) ? v[0] : v)?.trim();
      if (!want) throw coded('decision_unavailable', 'the answer names no option; nothing was pressed');
      const pick = (o: MenuOption): number => {
        if (o.held) throw heldError(o, kind);
        return o.n;
      };
      if (/^\d$/.test(want)) {
        const o = menu.options.find((x) => x.n === Number(want));
        if (o) return pick(o);
      }
      const same = menu.options.filter((x) => x.label.toLowerCase() === want.toLowerCase());
      if (same.length === 1) return pick(same[0]!);
      throw coded('decision_unavailable', `the menu has no option "${want.slice(0, 80)}"; nothing was pressed`);
    }
    default:
      throw coded('decision_unavailable', `a ${decision.kind} decision cannot be pressed in a terminal; nothing was pressed`);
  }
}

/**
 * Wait for a fresh screen read after an arrow key until the cursor reaches `expectCursor` (or
 * exits early if the menu disappears, changes fingerprint, or moves unexpectedly). Never presses
 * any key; preserves OV-5 fresh-read verification on real terminal UIs that redraw asynchronously.
 */
async function readSettledMenu(o: {
  pane: InputPane;
  kind: ScreenKind;
  expectedFp: string;
  cwd?: string;
  prevCursor?: number;
  expectCursor?: number;
  closed?: () => boolean;
  settleMs: number;
  pollMs: number;
}): Promise<{ menu?: PaneMenu; raw?: string; closed?: true }> {
  const deadline = o.expectCursor !== undefined ? Date.now() + o.settleMs : 0;
  for (;;) {
    if (o.closed?.()) return { closed: true };
    const raw = await o.pane.read(SCREEN_LINES);
    if (o.closed?.()) return { closed: true };
    const menu = raw !== undefined ? readMenu(o.kind, raw, o.cwd ? { cwd: o.cwd } : undefined) : undefined;
    if (
      o.expectCursor === undefined ||
      !menu ||
      menu.fp !== o.expectedFp ||
      menu.cursor === o.expectCursor ||
      (o.prevCursor !== undefined && menu.cursor !== o.prevCursor) ||
      Date.now() >= deadline
    ) {
      return { menu, raw };
    }
    await new Promise((r) => setTimeout(r, o.pollMs));
  }
}

/**
 * Answer a launch-time prompt (`origin: "pane"` only), walking the cursor one key at a time with
 * a fresh screen + `holds()` check and journaled key before every press (OV-5).
 */
export async function answerLaunchPrompt(o: {
  pane: InputPane;
  kind: ScreenKind;
  key: (cid: string, key: PaneKey) => void;
  cid: string;
  expectedFp: string;
  targetOption: number;
  cwd?: string;
  closed?: () => boolean;
  keySettleMs?: number;
  keyPollMs?: number;
}): Promise<'answered' | 'stale'> {
  const settleMs = o.keySettleMs ?? CARDS_PACE.keySettleMs ?? 800;
  const pollMs = o.keyPollMs ?? CARDS_PACE.keyPollMs ?? 40;
  let prevCursor: number | undefined;
  let expect: number | undefined;
  for (let step = 0; step < 12; step += 1) {
    if (o.closed?.()) return 'stale';
    if (!(await o.pane.holds()) || o.closed?.()) return 'stale';
    const read = await readSettledMenu({
      pane: o.pane,
      kind: o.kind,
      expectedFp: o.expectedFp,
      ...(o.cwd ? { cwd: o.cwd } : {}),
      ...(prevCursor !== undefined ? { prevCursor } : {}),
      ...(expect !== undefined ? { expectCursor: expect } : {}),
      ...(o.closed ? { closed: o.closed } : {}),
      settleMs,
      pollMs,
    });
    if (read.closed || read.raw === undefined) return 'stale';
    const menu = read.menu;
    if (!menu || menu.fp !== o.expectedFp || menu.promptClass === 'login') return 'stale';
    if (!menu.options.some((opt) => opt.n === o.targetOption && !opt.held)) return 'stale';
    if (expect !== undefined && menu.cursor !== expect) return 'stale';
    if (expect !== undefined && (!(await o.pane.holds()) || o.closed?.())) return 'stale';
    const k: PaneKey = menu.cursor === o.targetOption ? 'enter' : menu.cursor < o.targetOption ? 'down' : 'up';
    o.key(o.cid, k);
    if (!(await o.pane.key(k))) return 'stale';
    if (k === 'enter') return 'answered';
    prevCursor = menu.cursor;
    expect = k === 'down' ? menu.cursor + 1 : menu.cursor - 1;
  }
  return 'stale';
}

/** Retiring a control is not evidence that a person answered it in the terminal. */
export function withdrawQuestion(requestId: string, turnId?: string): HarnessEvent {
  return {
    ts: Date.now(), ...(turnId ? { turnId } : {}), level: 'detail', audience: 'status', durability: 'durable',
    body: { t: 'request.resolved', requestId, decision: null, by: 'runtime_cancelled' },
  };
}

export class PaneCards {
  private readonly kind: ScreenKind;
  private readonly pace: CardsPace;
  private open: (OpenCard & { menu: PaneMenu; mark?: number }) | undefined;
  /** A card an earlier process opened (from the cursor): kept if the same menu shows in the same turn, else resolved. */
  private restored: OpenCard | undefined;
  private restoredAt = 0;
  /** A menu seen once, waiting for its second read (the same turn, the same tool results read). */
  private candidate: { fp: string; at: number; turn?: string; mark?: number } | undefined;
  /** The menu just answered: not carded again until then. */
  private quiet: { fp?: string; until: number } | undefined;
  /** Bounded text of an unrecognised dialog seen on the last read (for the choiceless fallback request). */
  private unrecognized: string | undefined;
  /** Whether the last read showed a non-request feedback survey (never surfaced, never answered). */
  private feedback = false;
  /** The question an unrecognised prompt on the last read asks, in words (`promptQuestion`). */
  private question: string | undefined;
  /** Whether the last read showed an unrecognised dialog screen (even if herdr did not report `blocked`). */
  private dialogUnrecognized = false;
  /** Whether the last read showed a screen that asks nothing: idle, working, or the harness's own navigation. */
  private asksNothing = false;
  private next = 0;
  private reading = false;
  private readOnce = false;
  private answering = false;
  private missingQuestionsSince?: number;
  private closed = false;

  constructor(private readonly o: PaneCardsOptions) {
    this.kind = o.kind ?? 'claude-code';
    this.pace = { ...CARDS_PACE, ...o.pace };
  }

  /** The card open now (it rides in an observe session's cursor). */
  get card(): OpenCard | undefined {
    const c = this.open ?? this.restored;
    return c ? { requestId: c.requestId, fp: c.fp, ...(c.turnId !== undefined ? { turnId: c.turnId } : {}) } : undefined;
  }

  /** A card is currently pressing keys (`respond` in flight). */
  get isAnswering(): boolean {
    return this.answering;
  }

  /** A card is open, or one was just answered: the choiceless request is not opened meanwhile. */
  get busy(): boolean {
    if (this.hasQuestionCard) return true;
    return this.open !== undefined || this.restored !== undefined || this.answering || (this.quiet !== undefined && Date.now() < this.quiet.until);
  }

  /** A mismatched dialog needs its own fallback even if an earlier question is pending. */
  get hasQuestionCard(): boolean {
    return !this.dialogUnrecognized && this.pending().some(question => question.requestId);
  }

  /** Bounded plain lines of an unrecognised prompt seen on the last read, if any. */
  get unrecognizedText(): string | undefined {
    return this.unrecognized;
  }

  /** The question the unrecognised prompt on the last read asks, in words; undefined when no line asks one. */
  get unrecognizedQuestion(): string | undefined {
    return this.question;
  }

  /**
   * True when the last read showed a screen that asks the person nothing (an idle box, the harness
   * working, or its own navigation: a `/` or `@` completion list, a picker): what herdr reports as
   * `blocked` then is not a question (a fresh read of the screen goes before herdr's status).
   */
  get screenAsksNothing(): boolean {
    return this.asksNothing;
  }

  /** True when the last screen read showed a non-request feedback line (suppress choiceless blocked requests). */
  get feedbackVisible(): boolean {
    return this.feedback;
  }

  /** True when the last read showed an unrecognised dialog screen (so the session can surface a choiceless request even when herdr does not report `blocked`). */
  get hasUnrecognizedDialog(): boolean {
    return this.dialogUnrecognized;
  }

  /** True once at least one screen read has completed (for restart blocked-state reconciliation). */
  get hasRead(): boolean {
    return this.readOnce;
  }

  /** True when a menu has been read once and is waiting for its second stability read. */
  get hasCandidate(): boolean {
    return this.candidate !== undefined;
  }

  /** How long a blocked agent may take to show a card (two reads `stableMs` apart, at the read pace): the choiceless request waits this long first. */
  get graceMs(): number {
    return this.pace.readEveryMs + 2 * this.pace.stableMs;
  }

  /** After a restart: the card the cursor names (observe-only §6: matched by fingerprint before a new id is minted). */
  restore(c: OpenCard | undefined): void {
    if (c) {
      this.restored = { ...c };
      this.restoredAt = Date.now();
    }
  }

  close(): void {
    this.closed = true;
  }

  /**
   * Read the screen when it may show a menu (`watch`: herdr says blocked, or for agy an open turn
   * that may show a confirmation without herdr saying blocked) or a card is open; never waits on
   * the session's loop. Opens, keeps, or closes the card.
   */
  poll(watch: boolean): Promise<void> {
    const now = Date.now();
    if (this.closed || this.reading || this.answering || now < this.next) return Promise.resolve();
    if (!watch && !this.open && !this.restored && !this.candidate) {
      this.unrecognized = undefined;
      this.question = undefined;
      this.feedback = false;
      this.dialogUnrecognized = false;
      this.asksNothing = false;
      return Promise.resolve();
    }
    const pane = this.o.pane();
    if (!pane || !this.o.key) {
      const r = this.restored;
      if (r && now - this.restoredAt > RESTORE_WAIT_MS) {
        this.restored = undefined;
        this.resolve(r);
      }
      return Promise.resolve();
    }
    this.reading = true;
    this.next = now + this.pace.readEveryMs;
    void pane
      .read(SCREEN_LINES)
      .then(async (raw) => {
        if (this.closed || this.answering || raw === undefined) return;
        const proof = this.reofferPending;
        const candidates = proof && watch && this.o.canReoffer?.() ? this.pending() : undefined;
        const held = proof && candidates && candidates.some(q => q.requestId)
          && showsQuestions(raw, candidates) && await pane.holds();
        if (this.closed || this.answering) return;
        if (held) {
          // The owner can answer during holds() before the transcript records the reply.
          // Leave a changed screen to the next ordinary poll, without consuming the proof.
          if (proof !== this.reofferPending) return;
          const fresh = await pane.read(SCREEN_LINES);
          if (this.closed || this.answering || proof !== this.reofferPending) return;
          this.o.drainQuestions?.();
          if (this.closed || this.answering || proof !== this.reofferPending || fresh !== raw) return;
        }
        this.readOnce = true;
        const queue = this.pending();
        if (!queue.length || hasQuestionEditor(raw)) this.missingQuestionsSince = undefined;
        if (watch && showsQuestions(raw, queue)) {
          // Only ids already present before this read. Never confirm a card minted below.
          if (held && proof === this.reofferPending && this.o.canReoffer?.()) {
            this.confirmQuestions(proof);
            this.reofferPending = undefined;
          }
          this.feedback = this.dialogUnrecognized = this.asksNothing = false;
          this.question = this.unrecognized = undefined;
          this.seen(undefined, watch, pane.where());
          const turnId = this.o.turn();
          for (const question of queue) {
            if (question.requestId) continue;
            this.o.beforeOpen?.();
            question.requestId = `${this.o.base()}:question:v2:${randomBytes(8).toString('hex')}`;
            this.o.emit([{ ts: Date.now(), ...(turnId ? { turnId } : {}), level: 'primary', audience: 'status', durability: 'durable', body: questionCard(question.requestId, question) }]);
          }
          return;
        }
        // A delayed editor redraw after a reply (or a changed queue) must not become an
        // unrelated generic menu with its own answer path.
        if (this.kind === 'codex' && hasQuestionEditor(raw)) {
          // Even an identical editor may be a new call ahead of its rollout. Let ScreenWatch
          // surface a persistent mismatch after grace, including after the queue was cleared.
          this.feedback = this.asksNothing = false;
          this.dialogUnrecognized = true;
          this.question = this.unrecognized = undefined;
          this.seen(undefined, watch, pane.where());
          return;
        }
        if (isFeedbackPrompt(this.kind, raw)) {
          this.feedback = true;
          this.unrecognized = undefined;
          this.question = undefined;
          this.dialogUnrecognized = false;
          this.asksNothing = false;
          this.seen(undefined, watch, pane.where());
          return;
        }
        this.feedback = false;
        const menu = this.kind === 'opencode' ? openCodeMenu(raw, this.o.form?.()) : this.kind === 'gemini' ? geminiMenu(raw, this.o.form?.()) : readMenu(this.kind, raw, { cwd: this.o.cwd?.() });
        if (menu) {
          this.unrecognized = undefined;
          this.question = undefined;
          this.dialogUnrecognized = false;
          this.asksNothing = false;
        } else {
          // The harness's own navigation (a picker, a side pane, a completion list) is no question: it opens no request.
          const sc = readScreen(this.kind, raw);
          if (queue.some(question => question.requestId) && !hasQuestionEditor(raw) && (sc.kind === 'idle' || sc.kind === 'working')) {
            this.missingQuestionsSince ??= Date.now();
            if (Date.now() - this.missingQuestionsSince >= this.pace.stableMs) {
              for (const question of queue) {
                if (!question.requestId) continue;
                question.done = true;
                this.resolve({ requestId: question.requestId, turnId: this.o.turn() });
              }
            }
          }
          const isDialog = sc.kind === 'dialog' && !sc.nav;
          this.dialogUnrecognized = isDialog;
          this.asksNothing = sc.kind === 'idle' || sc.kind === 'working' || (sc.kind === 'dialog' && sc.nav === true);
          this.unrecognized = isDialog || (watch && !this.asksNothing) ? extractUnrecognizedPrompt(this.kind, raw) : undefined;
          this.question = this.unrecognized !== undefined ? promptQuestion(this.kind, raw) : undefined;
        }
        this.seen(menu, watch, pane.where());
      })
      .catch((e: unknown) => this.o.log?.('debug', `cards: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => (this.reading = false));
    return Promise.resolve();
  }

  private seen(menu: PaneMenu | undefined, watch: boolean, where: string): void {
    const now = Date.now();
    const turn = this.o.turn();
    const mark = this.o.mark?.();
    const r = this.restored;
    if (r) {
      this.restored = undefined;
      if (menu?.fp === r.fp && r.turnId === turn && !this.o.keyed?.(`r:${r.requestId}`)) {
        this.open = { ...r, menu, ...(mark !== undefined ? { mark } : {}) };
        return;
      }
      this.resolve(r);
    }
    const c = this.open;
    if (c) {
      if (menu?.fp === c.fp && c.turnId === turn && (c.mark === undefined || c.mark === mark)) {
        c.menu = menu;
        return;
      }
      this.open = undefined;
      this.resolve(c);
    }
    if (!menu || !watch) {
      this.candidate = undefined;
      return;
    }
    if (this.quiet && now < this.quiet.until && this.quiet.fp === menu.fp) return;
    const k = this.candidate;
    if (!k || k.fp !== menu.fp || k.turn !== turn || k.mark !== mark) {
      this.candidate = { fp: menu.fp, at: now, ...(turn !== undefined ? { turn } : {}), ...(mark !== undefined ? { mark } : {}) };
      this.next = now + this.pace.stableMs;
      return;
    }
    if (now - k.at < this.pace.stableMs) {
      this.next = k.at + this.pace.stableMs;
      return;
    }
    this.candidate = undefined;
    this.o.beforeOpen?.();
    const requestId = `${this.o.base()}:${menu.fp.slice(0, 8)}:${randomBytes(3).toString('hex')}`;
    this.open = { requestId, fp: menu.fp, menu, ...(turn !== undefined ? { turnId: turn } : {}), ...(mark !== undefined ? { mark } : {}) };
    this.o.emit([
      {
        ts: Date.now(),
        ...(turn !== undefined ? { turnId: turn } : {}),
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: cardBody(requestId, menu, where, this.kind, {
          ...(this.o.cwd?.() ? { cwd: this.o.cwd()! } : {}),
          ...(this.o.isStartup?.() ? { startup: true } : {}),
        }),
      } as HarnessEvent,
    ]);
  }

  private resolve(c: Pick<OpenCard, 'requestId' | 'turnId'>): void {
    this.o.emit([{ ts: Date.now(), ...(c.turnId !== undefined ? { turnId: c.turnId } : {}), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'request.resolved', requestId: c.requestId, decision: null, by: { kind: 'harness', where: 'terminal' } } } as HarnessEvent]);
  }

  /** The session ended or moved to another conversation: the open card closes (nothing is pressed). */
  drop(): void {
    const c = this.open ?? this.restored;
    this.open = undefined;
    this.restored = undefined;
    this.candidate = undefined;
    this.unrecognized = undefined;
    this.question = undefined;
    this.feedback = false;
    this.dialogUnrecognized = false;
    this.asksNothing = false;
    this.readOnce = false;
    if (c) this.resolve(c);
  }

  /** A missing call or a key journaled before a crash revokes the old answer target. */
  reconcileQuestions(missing: string[]): void {
    for (const question of this.pending()) {
      if (question.requestId && this.o.keyed?.(`r:${question.requestId}`)) {
        missing.push(question.requestId);
        delete question.requestId;
      }
    }
    for (const id of missing) this.o.emit([withdrawQuestion(id, this.o.requestTurn?.(id))]);
  }

  private reofferPending?: { turns?: ReadonlyMap<string, string> };

  /**
   * A new host rebinding this followed terminal holds its open questions only as hydrated, and
   * arms their schedule only when the harness re-offers them (RS-7). Re-offer each one still
   * pending here, unchanged and under its journaled turn, only while it can be answered: a pane,
   * no key journaled for it and no answer in flight. A host that already holds it ignores this.
   */
  reofferQuestions(turns?: ReadonlyMap<string, string>): void {
    // Pane follow can return before the parser even exists. Let the normal verified
    // screen read after replay consume the edge, coalescing overlapping rebinds.
    this.reofferPending = turns?.size === 0 ? undefined : { turns };
  }

  private confirmQuestions({ turns }: { turns?: ReadonlyMap<string, string> }): void {
    if (this.closed || this.answering || !this.o.pane() || !this.o.key) return;
    const events: HarnessEvent[] = [];
    for (const question of this.pending()) {
      const requestId = question.requestId;
      if (!requestId || question.transcriptResolution || this.o.keyed?.(`r:${requestId}`)) continue;
      const turnId = this.o.requestTurn?.(requestId);
      if (!turnId || (turns && turns.get(requestId) !== turnId)) continue;
      events.push({ ts: Date.now(), turnId, confirmOnly: true, level: 'debug', audience: 'internal', durability: 'durable', body: questionCard(requestId, question) });
    }
    if (events.length) this.o.emit(events);
  }

  private pending(): PaneQuestion[] {
    return [...(this.o.questions?.()?.values() ?? [])].filter(question => !question.done);
  }

  /**
   * A decision for a card (§6 "Answer"): the menu's keys, one at a time, each right after a fresh
   * read that matches the card (the same menu, its cursor where the last key put it, the card's turn
   * and tool results). Throws `stale_request` or `decision_unavailable`: nothing (more) pressed, and
   * the card is replaced (closed; a menu still there gets a fresh card).
   */
  async respond(requestId: string, decision: Decision): Promise<void> {
    const queue = this.pending();
    const question = queue.find(entry => entry.requestId === requestId);
    if (question) {
      const pane = this.o.pane();
      const turn = this.o.turn();
      const journal = this.o.key;
      if (this.answering || !pane || !journal || this.o.keyed?.(`r:${requestId}`)) throw coded('stale_request', 'Codex question editor is unavailable');
      this.answering = true;
      try {
        await answerInEditor({
          pane, queue, question, answer: questionAnswer(decision),
          current: () => {
            this.o.drainQuestions?.();
            const current = this.pending();
            return !this.closed && turn === this.o.turn() && current.length === queue.length && current.every((entry, index) => entry === queue[index]);
          },
          journal: key => journal(`r:${requestId}`, key), settleMs: this.pace.keySettleMs ?? 800, pollMs: this.pace.keyPollMs ?? 40,
        });
        question.done = true;
        this.quiet = { until: Date.now() + this.pace.quietMs };
      } catch (error) {
        const stillOpen = this.pending().find(entry => entry.requestId === requestId);
        if (stillOpen) {
          delete stillOpen.requestId;
          this.stale({ requestId, fp: stillOpen.fp, ...(turn ? { turnId: turn } : {}) }, pane.where(), 0, 'the Codex question changed or could not be answered');
        }
        throw error;
      } finally {
        this.answering = false;
      }
      return;
    }
    const c = this.open && this.open.requestId === requestId ? this.open : this.restored?.requestId === requestId ? this.restored : undefined;
    if (!c) {
      if (!requestId.startsWith('m:')) throw coded('decision_unavailable', 'this request shows no choices to press: answer it in its terminal; nothing was pressed');
      const message = 'this card is no longer open (its menu was answered or changed in the terminal); nothing was pressed';
      this.o.emit([{ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: `the answer was not pressed: ${message}` } } as HarnessEvent]);
      throw coded('stale_request', message);
    }
    if (this.answering) throw coded('stale_request', 'another answer is being pressed; nothing was pressed');
    this.answering = true;
    const cid = `r:${requestId}`;
    const mark = 'mark' in c ? c.mark : undefined;
    let pressed = 0;
    try {
      const form = this.o.form?.();
      if ((this.kind === 'opencode' || this.kind === 'gemini') && form && form.fp === c.fp) {
        const pane = this.o.pane();
        const key = this.o.key;
        if (!pane || !key) throw this.stale(c, harnessLabel(this.kind), 0, 'the pane changed');
        try {
          const answerForm = this.kind === 'gemini' ? answerGemini : answerOpenCode;
          await answerForm({ pane, form, decision,
            valid: () => !this.closed && this.o.form?.()?.fp === c.fp && this.o.turn() === c.turnId &&
              (mark === undefined || mark === this.o.mark?.()),
            journal: k => { key(cid, k); pressed++; },
            settleMs: this.pace.keySettleMs ?? 800, pollMs: this.pace.keyPollMs ?? 40 });
        } catch (error) {
          throw this.stale(c, pane.where(), pressed, error instanceof Error ? error.message : 'the form changed');
        }
        this.open = undefined;
        this.restored = undefined;
        this.quiet = { fp: c.fp, until: Date.now() + this.pace.quietMs };
        return;
      }
      let prevCursor: number | undefined;
      let expect: number | undefined;
      let target: number | 'escape' | undefined;
      let note: string | undefined;
      const settleMs = this.pace.keySettleMs ?? 800;
      const pollMs = this.pace.keyPollMs ?? 40;
      for (let step = 0; step < 12; step += 1) {
        const pane = this.o.pane();
        const where = pane?.where() ?? 'its terminal';
        if (!pane || !this.o.key || this.closed) throw this.stale(c, where, pressed, 'no keys can be pressed there now');
        // Before the read (a herdr call of its own), so that the read is the last look before the key.
        if (!(await pane.holds())) throw this.stale(c, where, pressed, 'the pane no longer holds the agent this session follows');
        const read = await readSettledMenu({
          pane,
          kind: this.kind,
          expectedFp: c.fp,
          ...(this.o.cwd?.() ? { cwd: this.o.cwd()! } : {}),
          ...(prevCursor !== undefined ? { prevCursor } : {}),
          ...(expect !== undefined ? { expectCursor: expect } : {}),
          closed: () => this.closed,
          settleMs,
          pollMs,
        });
        if (read.closed || this.closed) throw this.stale(c, where, pressed, 'the session closed');
        const raw = read.raw;
        const menu = read.menu;
        if (!menu || menu.fp !== c.fp) throw this.stale(c, where, pressed, raw === undefined ? 'herdr did not show its screen' : menu ? 'the menu changed' : 'the menu is no longer there');
        if (c.turnId !== this.o.turn()) throw this.stale(c, where, pressed, 'its turn ended');
        const now = this.o.mark?.();
        if (mark !== undefined && now !== mark) throw this.stale(c, where, pressed, 'a tool finished since the card opened (the menu there may be another with the same text)');
        if (expect !== undefined && menu.cursor !== expect) throw this.stale(c, where, pressed, 'the cursor is not where the last key put it');
        if (expect !== undefined && (!(await pane.holds()) || this.closed)) throw this.stale(c, where, pressed, this.closed ? 'the session closed' : 'the pane no longer holds the agent this session follows');
        if (target === undefined) {
          try {
            const value = decision.kind === 'answer' ? decision.answers.menu : undefined;
            const custom = decision.kind === 'answer' ? decision.answers.claudeSingleSelect : undefined;
            if (custom !== undefined) {
              if (!menu.claudeWriteIn || decision.kind !== 'answer' || Object.keys(decision.answers).length !== 1)
                throw new Error('not a writable Claude question');
              if (Array.isArray(custom)) {
                const text = custom[0];
                if (custom.length !== 1 || !text?.trim() || text !== text.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text))
                  throw new Error('invalid or unverifiable answer text');
                note = text;
                target = menu.claudeWriteIn;
              } else {
                const matches = menu.options.filter(o => !o.held && o.label === custom);
                if (matches.length !== 1) throw new Error('unknown or ambiguous choice');
                target = matches[0]!.n;
              }
            } else if (menu.codexWriteIn !== undefined && typeof value === 'string' && value.trim() && !menu.options.some(option => !option.held && option.label === value)) {
              if (/[\x00-\x08\x0b-\x1f\x7f]/.test(value)) throw new Error('invalid answer text');
              note = value;
              target = menu.codexWriteIn;
            } else target = optionOf(menu, decision, this.kind);
          } catch (e) {
            throw this.stale(c, where, pressed, e instanceof Error ? e.message.replace(/; nothing was pressed$/, '') : String(e), 'decision_unavailable');
          }
        }
        const key: PaneKey = target === 'escape' ? 'escape' : menu.cursor === target ? 'enter' :
          menu.horizontal ? ((target - menu.cursor + menu.options.length) % menu.options.length === 1 ? 'right' : 'left') : menu.cursor < target ? 'down' : 'up';
        if (key === 'enter' && note) {
          const verify = menu.claudeWriteIn
            ? claudeDraftCheck(raw!, menu.claudeWriteIn, note)
            : (screen: string) => confirmsNote(screen, menu, note!);
          if (!verify) throw this.stale(c, where, pressed, 'cannot verify an empty Claude editor');
          this.o.key(cid, 'paste');
          pressed += 1;
          if (!(await pane.paste(note))) throw this.stale(c, where, pressed, 'herdr did not confirm the paste');
          const deadline = Date.now() + settleMs;
          for (;;) {
            if (this.closed || !(await pane.holds())) throw this.stale(c, where, pressed, 'the pane changed');
            const screen = await pane.read(SCREEN_LINES);
            if (this.closed || c.turnId !== this.o.turn() || mark !== this.o.mark?.()) throw this.stale(c, where, pressed, 'the question changed');
            if (screen && verify(screen)) break;
            if (Date.now() >= deadline) throw this.stale(c, where, pressed, 'could not verify the answer draft');
            await new Promise(resolve => setTimeout(resolve, pollMs));
          }
        }
        // On disk before the key (OV-5): a restart never presses it again.
        this.o.key(cid, key);
        pressed += 1;
        if (!(await pane.key(key))) throw this.stale(c, where, pressed, 'herdr did not confirm the key');
        if (key === 'enter' || key === 'escape') {
          this.open = undefined;
          this.restored = undefined;
          this.quiet = { fp: c.fp, until: Date.now() + this.pace.quietMs };
          return;
        }
        prevCursor = menu.cursor;
        expect = menu.horizontal && typeof target === 'number' ? target : key === 'down' ? menu.cursor + 1 : menu.cursor - 1;
      }
      throw this.stale(c, this.o.pane()?.where() ?? 'its terminal', pressed, 'the cursor did not reach the option');
    } finally {
      this.answering = false;
    }
  }

  /** The card is replaced (§6: never a key on another menu): closed now, a menu still up gets a fresh card. */
  private stale(c: OpenCard, where: string, pressed: number, why: string, code: 'stale_request' | 'decision_unavailable' = 'stale_request'): Error {
    if (this.open === c) this.open = undefined;
    if (this.restored === c) this.restored = undefined;
    this.candidate = undefined;
    this.next = 0;
    this.resolve(c);
    const message = `${where}: ${why}; nothing ${pressed ? 'more ' : ''}was pressed${pressed ? ` (the cursor may have moved)` : ''}; a menu still there shows as a new card`;
    this.o.emit([{ ts: Date.now(), ...(c.turnId !== undefined ? { turnId: c.turnId } : {}), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: `the answer was not pressed: ${message}` } } as HarnessEvent]);
    return coded(code, message);
  }

  /**
   * Stop (§5.7): Escape, once, while the pane still holds the bound agent, right after a fresh read
   * that shows it working or the menu of the card open now (never a screen it cannot tell: a
   * person's own picker), journaled first. False: nothing to stop on its screen (nothing pressed).
   */
  async interrupt(cid: string): Promise<boolean> {
    const pane = this.o.pane();
    const before = this.o.turn();
    if (!pane || !this.o.key || this.closed || this.answering) return false;
    if (!(await pane.holds()) || this.closed) return false;
    const raw = await pane.read(SCREEN_LINES);
    if (raw === undefined || this.closed || this.answering) return false;
    const menu = readMenu(this.kind, raw, { cwd: this.o.cwd?.() });
    const card = this.open ?? this.restored;
    const onCard = menu !== undefined && card?.fp === menu.fp && menu.promptClass !== 'login' && menu.allowDeny !== false;
    if (!onCard && readScreen(this.kind, raw).kind !== 'working') return false;
    if ((this.kind === 'opencode' || this.kind === 'gemini') && (!before || before !== this.o.turn())) return false;
    this.o.key(cid, 'escape');
    const sent = await pane.key('escape');
    // OpenCode asks for a second Escape. Confirm only that exact prompt in the same
    // pane/turn. A new turn, dialog, timeout or an already-armed interrupt ends here.
    if (this.kind === 'opencode' && sent && !openCodeInterruptArmed(raw)) {
      const until = Date.now() + 640;
      while (Date.now() < until && !this.closed && !this.answering && this.o.turn() === before) {
        await new Promise(resolve => setTimeout(resolve, 45));
        const screen = await pane.read(SCREEN_LINES);
        if (!screen || readScreen('opencode', screen).kind !== 'working') break;
        if (!openCodeInterruptArmed(screen)) continue;
        if (!(await pane.holds()) || this.closed || this.answering || this.o.turn() !== before || Date.now() >= until) break;
        this.o.key(cid, 'escape');
        await pane.key('escape');
        break;
      }
    }
    this.quiet = { ...(menu ? { fp: menu.fp } : {}), until: Date.now() + this.pace.quietMs };
    this.next = 0;
    return true;
  }
}
