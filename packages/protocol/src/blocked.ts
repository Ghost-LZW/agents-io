import type { BlockedBy, BlockedRemedy, NoticeBlocked } from './events.js';

/*
 * A block as one notice (feature `notice.blocked`): every harness adapter and transcript parser
 * builds it here, so a refusal, a classifier's denial, a hook's and a sandbox's read the same in
 * every client whatever harness reported them.
 */

const REASON_MAX = 2000;
const TITLE_MAX = 300;
const KIND_MAX = 120;

const clip = (s: string, max: number): string => {
  const t = s.trim();
  if (t.length <= max) return t;
  let end = max - 1;
  const c = t.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return `${t.slice(0, end)}…`;
};

/** What a person can do about a block of `by`, when the harness says nothing more specific. */
export function blockedRemedy(by: BlockedBy): BlockedRemedy {
  switch (by) {
    case 'policy':
      return 'rephrase';
    case 'hook':
      return 'change_hook';
    case 'sandbox':
      return 'outside_sandbox';
    default:
      return 'allow';
  }
}

const WHO: Record<BlockedBy, string> = {
  policy: "the model's usage policy",
  harness: "the harness's permission check",
  hook: 'a hook',
  sandbox: 'the sandbox',
};

/**
 * The `notice` body of a block: `blocked` bounded and with its remedy, `message` one plain English
 * line for a reader that does not know the field ("blocked by a hook: Bash: rm -rf build: <reason>").
 */
export function blockedNotice(b: NoticeBlocked): { t: 'notice'; code: 'blocked'; message: string; blocked: NoticeBlocked } {
  const reason = b.reason !== undefined && b.reason.trim() ? clip(b.reason, REASON_MAX) : undefined;
  const title = b.title !== undefined && b.title.trim() ? clip(b.title.replace(/\s+/g, ' '), TITLE_MAX) : undefined;
  const kind = b.kind !== undefined && b.kind.trim() ? clip(b.kind, KIND_MAX) : undefined;
  const blocked: NoticeBlocked = {
    ...b,
    ...(reason !== undefined ? { reason } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(kind !== undefined ? { kind } : {}),
    remedy: b.remedy ?? blockedRemedy(b.by),
  };
  if (reason === undefined) delete blocked.reason;
  if (title === undefined) delete blocked.title;
  if (kind === undefined) delete blocked.kind;
  const what = b.what === 'reply' ? 'the reply' : b.what === 'prompt' ? 'the prompt' : b.what === 'stop' ? 'the end of the turn' : (title ?? 'a tool call');
  const why = reason ? `: ${reason.split('\n')[0]!.slice(0, 300)}` : '';
  return { t: 'notice', code: 'blocked', message: `${what} blocked by ${WHO[b.by] ?? WHO.harness}${why}`, blocked };
}
