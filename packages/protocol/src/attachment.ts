/*
 * Shared attachment metadata sanitizers used across pane staging, headless renderers,
 * client projections, and session briefs so client-supplied file names and media types
 * never reach model text or clients unescaped.
 */

const SAFE_CONCRETE_MIME_RE = /^[a-z0-9][a-z0-9.+-]{0,62}\/[a-z0-9][a-z0-9.+-]{0,62}$/;
const SAFE_WILDCARD_MIME_RE = /^[a-z0-9][a-z0-9.+-]{0,62}\/(?:\*|[a-z0-9][a-z0-9.+-]{0,62})$/;

/**
 * Sanitize a client-supplied attachment name into a single inert ASCII label token
 * (`[A-Za-z0-9._-]`, bounded length, never starting with `.`, `_`, or `-`).
 *
 * Strips Unicode format characters (`\p{Cf}`: zero-width spaces/joiners, bidi overrides,
 * BOM, Arabic letter mark), control characters, line separators, lone surrogates, and
 * shell/HTML/prompt-framing characters (`<`, `>`, `` ` ``, `$`, `|`, `[`, `]`, quotes,
 * spaces, path separators), and collapses runs of `.` so the output can never carry
 * free-form text, pseudo-tags, flags, or traversal segments.
 *
 * Returns `undefined` when `name` is absent or leaves no safe characters.
 */
export function safeAttachmentLabel(name: string | undefined, maxLen = 80): string | undefined {
  if (typeof name !== 'string') return undefined;
  const cleaned = name
    .replace(/\p{Cf}+/gu, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/_+/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[._]+$/, '')
    .slice(0, maxLen)
    .replace(/[._]+$/, '');
  return cleaned || undefined;
}

/**
 * Sanitize an attachment MIME type (`type/subtype`, lowercase, parameters stripped).
 * Falls back to `'application/octet-stream'` for malformed values.
 */
export function safeAttachmentMime(
  mime: string | undefined,
  opts: { allowWildcard?: boolean } = {},
): string {
  const base = (mime ?? '').split(';')[0]!.trim().toLowerCase();
  const re = opts.allowWildcard ? SAFE_WILDCARD_MIME_RE : SAFE_CONCRETE_MIME_RE;
  return re.test(base) ? base : 'application/octet-stream';
}
