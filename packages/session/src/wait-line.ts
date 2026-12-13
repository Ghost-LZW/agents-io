import type { FeedNoticeBlock, WaitEvent, WaitNoticeBlock } from '@agents-io/protocol';

/*
 * A wait's notice as one line (wait.ts sends it; `aio wait` and `aio notify` print it), apart from the
 * dispatcher so the CLI prints it without loading the session core (`@agents-io/session/lite`).
 */

/** Whitespace folded, at most `n` characters. */
export const oneLine = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * One notice as one line, the same in a chat and a terminal: `run:r_42 (dev) finished: completed.
 * Done: …`, `run:r_42 (dev) needs you: Rebase onto which branch?  1) main  2) release`. The child's
 * words (`lastText`, a question) are shown, never interpreted.
 */
export function waitNoticeLine(n: { event: WaitEvent | 'notice'; block: WaitNoticeBlock | FeedNoticeBlock }, textChars = 400): string {
  if (n.event === 'notice' || n.block.event === 'notice') {
    const nb = n.block as FeedNoticeBlock;
    return `[${nb.code}] ${oneLine(nb.text, textChars)}`;
  }
  const b = n.block;
  const who = `${b.child.sessionKey}${b.child.agent !== undefined ? ` (${b.child.agent})` : ''}${b.requestId ? ` [${b.requestId}]` : ''}`;
  if (n.event === 'needs_you') {
    const r = b.request;
    if (!r) return `${who} needs you: ${b.state ?? 'waiting'}${b.message ? ` (${oneLine(b.message, 200)})` : ''}.`;
    const q = r.questions?.[0];
    const options = q?.options?.length ? `  ${q.options.map((o, i) => `${i + 1}) ${oneLine(o.label, 60)}`).join('  ')}` : '';
    const more = (r.questions?.length ?? 0) > 1 ? ` (+${r.questions!.length - 1} more question${r.questions!.length > 2 ? 's' : ''})` : '';
    return `${who} needs you: ${oneLine(q?.text ?? r.title, 300)}${more}${options}`;
  }
  const what =
    n.event === 'finished'
      ? `finished: ${b.status ?? 'ended'}${b.exitCode !== undefined && b.exitCode !== 0 ? ` (exit ${b.exitCode})` : ''}`
      : `turn ${b.status ?? 'completed'}`;
  const error = b.error ? ` [${b.error.code}${b.error.message ? `: ${oneLine(b.error.message, 200)}` : ''}]` : '';
  const text = b.lastText ? ` ${oneLine(b.lastText, textChars)}` : '';
  return `${who} ${what}${error}.${text}`;
}
