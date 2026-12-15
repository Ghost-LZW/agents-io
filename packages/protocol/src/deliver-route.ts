import type { ReplyRoute } from './common.js';

/**
 * Only host deliver accepts the legacy quote spelling. Normalize it before
 * checking a backend's scope or choosing the send operation. The CLI uses the
 * same validation, but never decides whether a receipt requires a check.
 */
export function normalizeDeliverRoute(
  route: ReplyRoute & { replyTo?: string },
  options: { ifUnanswered?: boolean; manualReply?: boolean },
): { route: ReplyRoute; sourceId?: string } | { error: string } {
  const check = options.ifUnanswered === true;
  const manual = options.manualReply === true;
  if (check && manual) return { error: '--if-unanswered and --manual-reply are mutually exclusive' };
  if (!route || typeof route !== 'object' || Array.isArray(route)) return { error: 'expected a delivery route' };
  if (route.channel !== 'open-lark' || (route.replyTo === undefined && route.replyToMessageId === undefined)) {
    if (check || manual) return { error: 'reply options require an open-lark quote with replyToMessageId or replyTo' };
    return { route };
  }
  const { replyTo, replyToMessageId, account, conversationId, threadId } = route;
  const valid = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && s === s.trim() && !/[\x00-\x1f\x7f]/.test(s);
  if (!valid(account) || !valid(conversationId)) return { error: 'an open-lark quote needs an account and conversationId' };
  if (replyTo !== undefined && replyToMessageId !== undefined && replyTo !== replyToMessageId) {
    return { error: 'conflicting replyTo and replyToMessageId' };
  }
  const sourceId = replyToMessageId === undefined ? replyTo : replyToMessageId;
  if (!valid(sourceId)) return { error: 'replyToMessageId or replyTo must be a nonempty message ID' };
  return {
    route: { channel: route.channel, account, conversationId, ...(threadId !== undefined ? { threadId } : {}), replyToMessageId: sourceId },
    sourceId,
  };
}
