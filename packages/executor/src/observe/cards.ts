import { randomBytes } from 'node:crypto';
import type { Decision, HarnessEvent } from '@agents-io/protocol';
import type { InputPane, PaneKey } from './pane.js';
import { readClaudeMenu, readClaudeScreen, SCREEN_LINES, type ClaudeMenu, type MenuHeld, type MenuOption, type MenuRole } from './screen.js';

/*
 * Menus as cards, and stop (docs/design/observe-only §6, §5.7, increment 5; herdr and Claude Code),
 * for an adopted terminal agent and for a pane-hosted session alike (docs/design/session-placement
 * §5.6 step 3). Keys go only into the pane the session bound, each one (OV-5):
 *
 *   - after a fresh read of the screen whose menu has the card's fingerprint (`readClaudeMenu`: what
 *     it shows but its cursor) and, for an arrow's next key, the cursor where that arrow put it;
 *   - while the pane still holds the bound agent (`InputPane.holds`: its process, its terminal under
 *     that pane id; PL-9);
 *   - journaled (fsync) under its command's `cid` before it is pressed (`r:<requestId>` for an
 *     answer, `i:<turnId>` for a stop): the runtime never runs a command again once one of its keys
 *     is journaled, so a restart never presses a key twice;
 *   - one at a time (`up`/`down` toward the chosen option, then `enter`; `escape` for deny and stop).
 *     No digit: it chooses at once in Claude Code's menus, with no read before the confirming key.
 *
 * Cards: while herdr says the agent is blocked (or a card is open), the screen is read (one read at a
 * time, off the session's loop, every `readEveryMs`); a menu seen with the same fingerprint on two
 * reads at least `stableMs` apart opens one `request.opened` (the choiceless request, if open, is
 * resolved first): a permission menu as `tool_approval` (`file_change` for an edit) whose
 * `allowedDecisions` are the decisions it offers (`allow_once` its Yes, `allow_session` its "don't ask
 * again", `deny` its No, pressed as Escape); any other numbered menu as a `question` answered by
 * option (`answer`, or `deny` = Escape). The keys and the fingerprint stay here; the card carries the
 * question, what it asks about and the options. A menu that changed or went away closes its card
 * (`request.resolved`, by the harness); a changed one gets a fresh card (a new id). A card is also
 * tied to its turn and to the count of tool results the transcript showed when it opened: two menus
 * with the same text are the same menu on screen, so a turn that ended or a tool that finished since
 * (the menu answered in the terminal, an identical one shown after it) closes the card too, and the
 * menu still there gets a fresh one. An answer whose read does not match, or that names what the menu
 * does not offer, ends `stale_request` or `decision_unavailable` with nothing more pressed, and the
 * card is replaced (never left open with the lane's request resolved). Options left to the terminal
 * (`MenuOption.held`: a "don't ask again" Claude Code keeps beyond its session, a free-text choice, a
 * mode change) are never pressed: the card names them in its preview. After an answer the same menu
 * is not carded again for `quietMs` (Claude Code takes the key).
 */

export interface CardsPace {
  readEveryMs: number;
  /** Two reads this far apart must show the same menu before its card opens. */
  stableMs: number;
  /** After an answer or a stop, the menu answered is not carded again for this long. */
  quietMs: number;
}

export const CARDS_PACE: CardsPace = { readEveryMs: 1000, stableMs: 300, quietMs: 2000 };

/** A card open now: its id, the menu's fingerprint, the turn it belongs to. */
export interface OpenCard {
  requestId: string;
  fp: string;
  turnId?: string;
}

export interface PaneCardsOptions {
  /** The pane now; undefined: no read and no key now. */
  pane: () => InputPane | undefined;
  /** Journal a key (fsync) under its command's cid before it is pressed; throws: not pressed. Absent: nothing is ever pressed. */
  key: ((cid: string, key: PaneKey) => void) | undefined;
  emit: (events: HarnessEvent[]) => void;
  /** The request ids' stem (`m:<fileKey>`). */
  base: () => string;
  /** The turn a new card belongs to (the host's id where the native turn is a host turn). */
  turn: () => string | undefined;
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

/** Why an option is left to the terminal, as the card says it. */
/** `request.opened.heldOptions[].why`: the code a display words for an option only the terminal takes. */
const HELD_WHY: Record<MenuHeld, 'kept_beyond_session' | 'free_text' | 'permission_mode'> = { persists: 'kept_beyond_session', free_text: 'free_text', mode: 'permission_mode' };

const HELD_NOTE: Record<MenuHeld, string> = {
  persists: 'Claude Code keeps this rule in its settings beyond this session',
  free_text: "it opens Claude Code's own text field",
  mode: "it changes Claude Code's permission mode",
};

/** The card of a menu (`request.opened`'s body), from what the screen shows. */
export function cardBody(requestId: string, menu: ClaudeMenu, where: string): Extract<HarnessEvent['body'], { t: 'request.opened' }> {
  const permission = menu.kind === 'permission';
  const offered = menu.options.filter((o) => !o.held);
  const roles = permission ? ORDER.filter((r) => offered.some((o) => o.role === r)) : [];
  // Options only the terminal takes go as data (`heldOptions`, a display words `why`), not as text in the preview.
  const held = menu.options.filter((o) => o.held).map((o) => ({ label: o.label.slice(0, 200), why: HELD_WHY[o.held!] }));
  const about = [menu.header, menu.preview]
    .filter((x): x is string => !!x)
    .join('\n')
    .slice(0, 4000);
  // The edit menu's "during this session" switches Claude Code to accepting every edit until it exits: said on the option.
  const describe = (o: MenuOption): string | undefined =>
    o.role === 'allow_session' ? [o.description, menu.target === 'file' ? "for the rest of Claude Code's session: every edit, not only this one" : "for the rest of Claude Code's session"].filter(Boolean).join('; ') : o.description;
  return {
    t: 'request.opened',
    requestId,
    kind: permission ? (menu.target === 'file' ? 'file_change' : 'tool_approval') : 'question',
    title: `Claude Code asks in ${where}: ${menu.title}`.slice(0, 500),
    risk: permission && menu.target === 'file' ? { writes: true } : {},
    ...(about ? { inputPreview: about } : {}),
    ...(held.length ? { heldOptions: held } : {}),
    questions: [
      {
        id: 'menu',
        text: menu.title,
        ...(menu.header ? { header: menu.header.slice(0, 200) } : {}),
        options: offered.map((o) => {
          const d = describe(o);
          return { label: o.label, ...(d ? { description: d } : {}) };
        }),
      },
    ],
    allowedDecisions: permission ? roles : offered.length ? ['answer', 'deny'] : ['deny'],
    allowAlways: roles.includes('allow_session'),
    defaultDeny: false,
  };
}

const heldError = (o: MenuOption) => coded('decision_unavailable', `"${o.label.slice(0, 80)}" is chosen in its terminal only (${HELD_NOTE[o.held!]}); nothing was pressed`);

/** The option an answer names: its digit, else its label (case aside, unique). */
export function optionOf(menu: ClaudeMenu, decision: Decision): number | 'escape' {
  switch (decision.kind) {
    case 'deny':
      // Claude Code's menus take Escape as their No (a permission menu) or as cancel (a question).
      return 'escape';
    case 'allow_once':
    case 'allow_session': {
      const o = menu.kind === 'permission' ? menu.options.find((x) => x.role === decision.kind) : undefined;
      if (!o) throw coded('decision_unavailable', `this menu does not offer ${decision.kind === 'allow_once' ? 'allow once' : 'allow for the session'}; nothing was pressed`);
      if (o.held) throw heldError(o);
      return o.n;
    }
    case 'answer': {
      const v = decision.answers.menu ?? Object.values(decision.answers)[0];
      const want = (Array.isArray(v) ? v[0] : v)?.trim();
      if (!want) throw coded('decision_unavailable', 'the answer names no option; nothing was pressed');
      const pick = (o: MenuOption): number => {
        if (o.held) throw heldError(o);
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

export class PaneCards {
  private readonly pace: CardsPace;
  private open: (OpenCard & { menu: ClaudeMenu; mark?: number }) | undefined;
  /** A card an earlier process opened (from the cursor): kept if the same menu shows in the same turn, else resolved. */
  private restored: OpenCard | undefined;
  private restoredAt = 0;
  /** A menu seen once, waiting for its second read (the same turn, the same tool results read). */
  private candidate: { fp: string; at: number; turn?: string; mark?: number } | undefined;
  /** The menu just answered: not carded again until then. */
  private quiet: { fp?: string; until: number } | undefined;
  private next = 0;
  private reading = false;
  private answering = false;
  private closed = false;

  constructor(private readonly o: PaneCardsOptions) {
    this.pace = { ...CARDS_PACE, ...o.pace };
  }

  /** The card open now (it rides in an observe session's cursor). */
  get card(): OpenCard | undefined {
    const c = this.open ?? this.restored;
    return c ? { requestId: c.requestId, fp: c.fp, ...(c.turnId !== undefined ? { turnId: c.turnId } : {}) } : undefined;
  }

  /** A card is open, or one was just answered: the choiceless request is not opened meanwhile. */
  get busy(): boolean {
    return this.open !== undefined || this.restored !== undefined || this.answering || (this.quiet !== undefined && Date.now() < this.quiet.until);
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
   * Read the screen when it may show a menu (`blocked`: herdr says so) or a card is open; never
   * waits on the session's loop. Opens, keeps, or closes the card.
   */
  poll(blocked: boolean): Promise<void> {
    const now = Date.now();
    if (this.closed || this.reading || this.answering || now < this.next) return Promise.resolve();
    if (!blocked && !this.open && !this.restored && !this.candidate) return Promise.resolve();
    const pane = this.o.pane();
    if (!pane || !this.o.key) {
      // No keys here (herdr off, input turned off after a restart; not just a reopen still waiting for its first scan):
      // a card an earlier process opened cannot be answered from here; it closes.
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
      .then((raw) => {
        if (this.closed || this.answering || raw === undefined) return;
        this.seen(readClaudeMenu(raw), blocked, pane.where());
      })
      .catch((e: unknown) => this.o.log?.('debug', `cards: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => (this.reading = false));
    return Promise.resolve();
  }

  private seen(menu: ClaudeMenu | undefined, blocked: boolean, where: string): void {
    const now = Date.now();
    const turn = this.o.turn();
    const mark = this.o.mark?.();
    const r = this.restored;
    if (r) {
      this.restored = undefined;
      // The same menu is still up after the restart, in the same turn, and no answer of it was being pressed then: its card stays, no second one.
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
      // Answered or changed in the terminal (a turn ended, a tool finished: an identical menu after it is another): its card closes; a menu there gets its own card.
      this.open = undefined;
      this.resolve(c);
    }
    if (!menu || !blocked) {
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
    this.o.emit([{ ts: Date.now(), ...(turn !== undefined ? { turnId: turn } : {}), level: 'primary', audience: 'status', durability: 'durable', body: cardBody(requestId, menu, where) } as HarnessEvent]);
  }

  private resolve(c: OpenCard): void {
    this.o.emit([{ ts: Date.now(), ...(c.turnId !== undefined ? { turnId: c.turnId } : {}), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'request.resolved', requestId: c.requestId, decision: null, by: { kind: 'harness' } } } as HarnessEvent]);
  }

  /** The session ended or moved to another conversation: the open card closes (nothing is pressed). */
  drop(): void {
    const c = this.open ?? this.restored;
    this.open = undefined;
    this.restored = undefined;
    this.candidate = undefined;
    if (c) this.resolve(c);
  }

  /**
   * A decision for a card (§6 "Answer"): the menu's keys, one at a time, each right after a fresh
   * read that matches the card (the same menu, its cursor where the last key put it, the card's turn
   * and tool results). Throws `stale_request` or `decision_unavailable`: nothing (more) pressed, and
   * the card is replaced (closed; a menu still there gets a fresh card), so the lane's resolved
   * request never leaves a card open here. A request that is not a card (the choiceless one, which
   * shows no choices) is refused `decision_unavailable`.
   */
  async respond(requestId: string, decision: Decision): Promise<void> {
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
      let expect: number | undefined;
      let target: number | 'escape' | undefined;
      for (let step = 0; step < 12; step += 1) {
        const pane = this.o.pane();
        const where = pane?.where() ?? 'its terminal';
        if (!pane || !this.o.key || this.closed) throw this.stale(c, where, pressed, 'no keys can be pressed there now');
        // Before the read (a herdr call of its own), so that the read is the last look before the key.
        if (!(await pane.holds())) throw this.stale(c, where, pressed, 'the pane no longer holds the agent this session follows');
        const raw = await pane.read(SCREEN_LINES);
        if (this.closed) throw this.stale(c, where, pressed, 'the session closed');
        const menu = raw !== undefined ? readClaudeMenu(raw) : undefined;
        if (!menu || menu.fp !== c.fp) throw this.stale(c, where, pressed, raw === undefined ? 'herdr did not show its screen' : menu ? 'the menu changed' : 'the menu is no longer there');
        if (c.turnId !== this.o.turn()) throw this.stale(c, where, pressed, 'its turn ended');
        const now = this.o.mark?.();
        if (mark !== undefined && now !== mark) throw this.stale(c, where, pressed, 'a tool finished since the card opened (the menu there may be another with the same text)');
        if (expect !== undefined && menu.cursor !== expect) throw this.stale(c, where, pressed, 'the cursor is not where the last key put it');
        if (target === undefined) {
          try {
            target = optionOf(menu, decision);
          } catch (e) {
            throw this.stale(c, where, pressed, e instanceof Error ? e.message.replace(/; nothing was pressed$/, '') : String(e), 'decision_unavailable');
          }
        }
        const key: PaneKey = target === 'escape' ? 'escape' : menu.cursor === target ? 'enter' : menu.cursor < target ? 'down' : 'up';
        // On disk before the key (OV-5): a restart never presses it again.
        this.o.key(cid, key);
        pressed += 1;
        if (!(await pane.key(key))) throw this.stale(c, where, pressed, 'herdr did not confirm the key');
        if (key === 'enter' || key === 'escape') {
          // Answered: Claude Code takes it; this menu is not carded again meanwhile.
          this.open = undefined;
          this.restored = undefined;
          this.quiet = { fp: c.fp, until: Date.now() + this.pace.quietMs };
          return;
        }
        expect = key === 'down' ? menu.cursor + 1 : menu.cursor - 1;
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
    if (!pane || !this.o.key || this.closed || this.answering) return false;
    if (!(await pane.holds()) || this.closed) return false;
    const raw = await pane.read(SCREEN_LINES);
    if (raw === undefined || this.closed || this.answering) return false;
    const menu = readClaudeMenu(raw);
    const card = this.open ?? this.restored;
    const onCard = menu !== undefined && card?.fp === menu.fp;
    if (!onCard && readClaudeScreen(raw).kind !== 'working') return false;
    this.o.key(cid, 'escape');
    await pane.key('escape');
    // A menu Escape answered closes its card at the next read; it is not carded again meanwhile.
    this.quiet = { ...(menu ? { fp: menu.fp } : {}), until: Date.now() + this.pace.quietMs };
    this.next = 0;
    return true;
  }
}
