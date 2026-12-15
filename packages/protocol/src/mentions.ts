/** An optional channel-neutral envelope in RenderedMessage.channelData. Older channels use
 * RenderedMessage.text, which always carries a readable fallback. */
export const MENTIONS_KEY = 'agents-io/mentions';
export interface MentionsData {
  /** Channel user IDs. An optional key refers to a local placeholder such as @_user_1. */
  targets: { id: string; name?: string; key?: string }[];
  /** Body without the fallback prefix. */
  text: string;
}
