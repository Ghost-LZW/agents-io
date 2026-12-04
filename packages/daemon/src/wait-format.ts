import type { Wait, WaitEvent, WaitNotice } from '@agents-io/protocol';

/*
 * How the terminal shows waits and notices (`aio wait`, `aio notify`, `aio wait list`, `/waits` in
 * `aio attach`). A notice's `lastText` is the child's own words: shown, never interpreted.
 */

const oneLine = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** One line: `run:r_42 (dev) finished: completed. Done: …`. */
export function formatNotice(n: WaitNotice, o: { time?: boolean; textChars?: number } = {}): string {
  const b = n.block;
  const who = `${b.child.sessionKey}${b.child.agent !== undefined ? ` (${b.child.agent})` : ''}`;
  const what =
    n.event === 'finished'
      ? `finished: ${b.status ?? 'ended'}${b.exitCode !== undefined && b.exitCode !== 0 ? ` (exit ${b.exitCode})` : ''}`
      : n.event === 'turn'
        ? `turn ${b.status ?? 'completed'}`
        : 'needs you';
  const error = b.error ? ` [${b.error.code}${b.error.message ? `: ${oneLine(b.error.message, 200)}` : ''}]` : '';
  const text = b.lastText ? ` ${oneLine(b.lastText, o.textChars ?? 400)}` : '';
  const time = o.time ? `${new Date(n.at).toLocaleTimeString()}  ` : '';
  return `${time}${who} ${what}${error}.${text}`;
}

/** `aio wait`'s exit code for the notice it ends on: 0 completed, 1 failed (or anything else), 10 needs you. */
export function noticeExitCode(n: WaitNotice): number {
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
