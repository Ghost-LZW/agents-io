/*
 * The one line a title is made of when it comes from a message (a session's first message, an
 * earlier session's first prompt): its first non-empty line, the harness placeholders taken out,
 * spaces collapsed, cut to a length. Plain, no TypeBox (`@agents-io/protocol/lite` too).
 */

/**
 * What a terminal harness writes into a prompt's text in place of something pasted: Claude Code's
 * and Codex's `[Image #N]`, Claude Code's `[Pasted text #N +M lines]` (or `[Pasted text #N]`),
 * Codex's `[Pasted Content N chars]`. Antigravity writes neither (its images come as blocks the
 * parser takes out). Not a person's words, so never a title's.
 */
export const HARNESS_PLACEHOLDER = /\[(?:Image #\d+|Pasted text #\d+(?: \+\d+ lines?)?|Pasted Content \d+ chars?)\]/g;

/** A text without the harness placeholders (`HARNESS_PLACEHOLDER`); the spaces they leave are not collapsed here. */
export function withoutPlaceholders(text: string): string {
  return text.replace(HARNESS_PLACEHOLDER, '');
}

/**
 * The first non-empty line of a text with the harness placeholders taken out, its spaces collapsed,
 * cut to `max` characters (the last one `…` when cut); undefined when no line has anything left.
 */
export function titleLine(text: string, max = 80): string | undefined {
  const line = withoutPlaceholders(text)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .find((l) => l.length > 0);
  if (!line) return undefined;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
