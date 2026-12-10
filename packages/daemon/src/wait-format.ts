import type { Wait, WaitEvent, WaitNotice } from '@agents-io/protocol';
import { waitNoticeLine } from '@agents-io/session/lite';

/*
 * How the terminal shows waits and notices (`aio wait`, `aio notify`, `aio wait list`, `/waits` in
 * `aio attach`). A notice's `lastText` is the child's own words: shown, never interpreted.
 */

/**
 * One line (`run:r_42 (dev) finished: completed. Done: …`, the same line a chat gets), and for a
 * child that needs you, a second line saying how to answer from here.
 */
export function formatNotice(n: WaitNotice, o: { time?: boolean; textChars?: number } = {}): string {
  const time = o.time ? `${new Date(n.at).toLocaleTimeString()}  ` : '';
  const line = `${time}${waitNoticeLine(n, o.textChars ?? 400)}`;
  const hint = n.event === 'needs_you' ? answerHint(n) : undefined;
  return hint ? `${line}\n  ${hint}` : line;
}

/** How to answer a child's request from a terminal (`aio answer`), or where it can be answered. */
function answerHint(n: WaitNotice): string | undefined {
  if (n.block.event === 'notice') return undefined;
  const r = n.block.request;
  if (!r) return n.block.state === 'stalled' ? `(look at it where it runs: aio attach --session ${n.child})` : undefined;
  // Asked of someone else (a chat identity that is not you): `aio answer` would be refused.
  if (!r.answerable) return '(asked of someone else: answered on its card where it was asked)';
  const head = `aio answer ${n.child} ${r.requestId}`;
  if (r.kind === 'question' || r.kind === 'elicitation') {
    const q = r.questions?.[0];
    if (q?.options?.length && (r.questions?.length ?? 0) <= 1) return `${head} --choose 1${q.multiSelect ? '[,2…]' : ''}   (or --text "…")`;
    return `${head} --text "…"`;
  }
  return `${head} --allow | --deny [why]`;
}

/** `aio wait`'s exit code for the notice it ends on: 0 completed, 1 failed (or anything else), 10 needs you. */
export function noticeExitCode(n: WaitNotice): number {
  if (n.event === 'notice' || n.block.event === 'notice') return 0;
  if (n.event === 'needs_you') return 10;
  return n.block.status === 'completed' ? 0 : 1;
}

/** One line of `aio wait list` (tab-separated). */
export function formatWait(w: Wait): string {
  const waiter = 'person' in w.waiter ? `person:${w.waiter.person}${w.waiter.route === undefined ? '' : typeof w.waiter.route === 'string' ? ` (${w.waiter.route})` : ` (${w.waiter.route.channel}:${w.waiter.route.conversationId})`}` : `session:${w.waiter.session}`;
  const until = typeof w.until === 'string' ? w.until : `input ${w.until.inputId}`;
  return [w.id, w.state, w.child.sessionKey, waiter, w.events.join(','), `until ${until}`, w.madeBy].join('\t');
}

/** `--for needs_you,turn,finished`. */
export function parseWaitEvents(s: string): WaitEvent[] | string {
  const names = s.split(',').map((x) => x.trim()).filter(Boolean);
  const bad = names.find((x) => x !== 'needs_you' && x !== 'turn' && x !== 'finished');
  if (bad !== undefined || !names.length) return `--for takes needs_you, turn, finished (comma-separated)${bad !== undefined ? `, not ${JSON.stringify(bad)}` : ''}`;
  return [...new Set(names)] as WaitEvent[];
}
