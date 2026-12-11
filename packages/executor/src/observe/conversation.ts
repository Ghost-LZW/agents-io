import type { HarnessEvent } from '@agents-io/protocol';
import type { PaneCards } from './cards.js';
import type { PaneInput } from './input.js';
import type { ScreenWatch } from './watch.js';

/*
 * Which conversation a terminal holds now, for every session that follows one (decision 68: a
 * session the host started in a herdr tab and one it follows in a terminal a person opened are one
 * kind of session). One rule decides, one sequence ends the session; each session only says what
 * it saw (`ConversationLook`) and calls `endConversation` when the rule says so.
 *
 *   - switched: the terminal proves another conversation (an explicit id: the registry, a session
 *     hook, herdr's report; bound to its transcript, or named while it starts): `/clear`, `/resume`;
 *   - unbound: it proves none any more, confirmed: at once for a fact, after `UNBIND_CONFIRM_SCANS`
 *     looks in a row when only the mux misses it (a herdr restart that renumbered can pass);
 *   - wait: no proof right now for a reason that passes (a failed scan, herdr did not answer, a
 *     registry file being rewritten, the same id still starting): nothing ends;
 *   - held: it holds this conversation.
 *
 * The end drains what the old transcript holds, resolves the choiceless request and the card,
 * ends an open turn `interrupted conversation_cleared`, settles a pending typed input
 * (`conversation_cleared`, nothing typed again) and says so in a notice the host turns into its
 * `session_ended` naming the new conversation (harness/remote). The old session's history is kept;
 * it never follows the new conversation (a session is one conversation).
 */

/** Looks in a row a terminal its mux does not show must miss before that is an unbind. */
export const UNBIND_CONFIRM_SCANS = 3;

/** What one look at the terminal said. */
export interface ConversationLook {
  /** The conversation it names now, if any. */
  nativeId?: string;
  /** That id is proved: bound to its transcript. */
  bound: boolean;
  /** That id is named by the process while it starts (no transcript yet): proved too. */
  starting?: boolean;
  /** No proof now for a reason that passes. */
  transient: boolean;
  /** Only its mux misses it now (may pass: confirmed over several looks). */
  muxMissing?: boolean;
  /** Why it is unbound, said in the end notice. */
  note?: string;
}

export type ConversationEnd = { kind: 'switched'; nativeId: string } | { kind: 'unbound'; note: string };

/** The rule, with what it remembers across looks (the misses in a row, whether it was ever bound). */
export class ConversationCheck {
  private misses = 0;

  constructor(private hadBound: boolean) {}

  /** `held`, `wait`, or how the session ends. `native`: the conversation the session follows. */
  look(native: string, l: ConversationLook): 'held' | 'wait' | ConversationEnd {
    if (l.nativeId !== undefined && l.nativeId !== native && (l.bound || l.starting === true)) return { kind: 'switched', nativeId: l.nativeId };
    if (!l.bound) {
      if (l.transient || (l.nativeId === native && l.starting === true)) {
        this.misses = 0;
        return 'wait';
      }
      if (this.hadBound && l.muxMissing === true && (l.nativeId === undefined || l.nativeId === native)) {
        this.misses += 1;
        if (this.misses < UNBIND_CONFIRM_SCANS) return 'wait';
      }
      return { kind: 'unbound', note: l.note ?? 'no active conversation proved' };
    }
    this.misses = 0;
    this.hadBound = true;
    return 'held';
  }
}

/** The parts of a session the end touches. */
export interface ConversationParts {
  /** Read what the old transcript holds now. */
  drain(): void;
  watch: ScreenWatch;
  cards?: PaneCards;
  parser?: { end(why: 'conversation_cleared'): HarnessEvent[] };
  input?: PaneInput;
  signal(events: HarnessEvent[]): void;
  /** Where it runs, said to a pending input (`herdr w1:p2`). */
  where: string;
}

/** End the session on its conversation's end (the sequence above). */
export function endConversation(p: ConversationParts, end: ConversationEnd): void {
  p.drain();
  p.watch.resolve();
  p.cards?.drop();
  p.signal(p.parser?.end('conversation_cleared') ?? []);
  p.input?.cleared(p.where, end.kind === 'switched' ? `switched to conversation ${end.nativeId}` : 'left this conversation');
  p.signal([{ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: conversationEndNotice(end) } }]);
}

/** The end notice: the session's last words, and its close reason (the host reads the new id from it). */
export function conversationEndNotice(end: ConversationEnd): string {
  return end.kind === 'switched'
    ? `switched to conversation ${end.nativeId}: this session ended and its history is kept`
    : `left conversation without proving a new one (${end.note}): this session ended and its history is kept`;
}

/** Whether a notice is an end notice (`conversationEndNotice`). */
export function isConversationEndNotice(message: string): boolean {
  return message.startsWith('switched to conversation ') || message.startsWith('left conversation without proving a new one');
}
