import { Type, type Static } from '@sinclair/typebox';

/*
 * The whole of an item's text, read on demand (feature `session.item.full`, docs/HOSTS.md §4.53).
 * The event stream carries a bounded preview of a tool's output (`result.preview`), of its input
 * (`inputSummary`) and of a thinking block; `ItemSummary.full` says which of them were cut and how
 * large the whole is. `session.item.full` reads the whole from where the session keeps it on its
 * machine (the transcript or rollout file, or the harness), page by page: nothing larger than a
 * page is ever pushed, and nothing is stored again.
 */

export const ITEM_FULL_LIMITS = {
  /** A page's characters when the caller does not say. */
  defaultMaxChars: 256 * 1024,
  /** A page's characters at most (an answer stays far below `EXEC_LIMITS.maxFrame`). */
  maxChars: 512 * 1024,
  /** A part longer than this is read up to it (`cut`). */
  maxSourceChars: 16 * 1024 * 1024,
  /** A transcript is searched up to this many bytes. */
  maxScanBytes: 512 * 1024 * 1024,
  /** A JSONL line longer than this is skipped by the readers. */
  maxLineBytes: 64 * 1024 * 1024,
} as const;

/**
 * Which text of the item: `result` what the call gave back (a subagent's: its report); `input` what
 * it was called with (a command's command line, a subagent's prompt, the arguments otherwise; a
 * person's message: its whole text); `text` what the item says itself (a thinking block).
 */
export const ItemFullPart = Type.Union([Type.Literal('result'), Type.Literal('input'), Type.Literal('text')]);
export type ItemFullPart = Static<typeof ItemFullPart>;

export const ItemFullReason = Type.Union([
  /** The item is not in the session's source (another conversation, or the source was rewritten). */
  Type.Literal('not_found'),
  /** The item is there, without that part. */
  Type.Literal('no_content'),
  /** The machine the session runs on is offline. */
  Type.Literal('machine_away'),
  /** Neither the harness nor the executor there reads whole items. */
  Type.Literal('unsupported'),
]);
export type ItemFullReason = Static<typeof ItemFullReason>;

/**
 * `ItemSummary.full`: the parts of an item whose preview in the event was cut, each with the size of
 * its whole in UTF-8 bytes (what a client says before it loads it: "Show all (48 KB)").
 */
export const ItemFullSizes = Type.Object(
  {
    result: Type.Optional(Type.Integer({ minimum: 0 })),
    input: Type.Optional(Type.Integer({ minimum: 0 })),
    text: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: true },
);
export type ItemFullSizes = Static<typeof ItemFullSizes>;

/**
 * One page of an item's part. `offset` and `next` count UTF-16 code units (never inside a surrogate
 * pair); `total` is the part's length in them, `bytes` its size in UTF-8. `next` is absent on the
 * last page. `cut`: the part was longer than `ITEM_FULL_LIMITS.maxSourceChars`, and `total` is where
 * it was read to.
 */
export const SessionItemFullAnswer = Type.Object({
  sessionKey: Type.String(),
  itemId: Type.String(),
  part: ItemFullPart,
  available: Type.Boolean(),
  reason: Type.Optional(ItemFullReason),
  text: Type.String(),
  offset: Type.Integer({ minimum: 0 }),
  total: Type.Integer({ minimum: 0 }),
  bytes: Type.Integer({ minimum: 0 }),
  next: Type.Optional(Type.Integer({ minimum: 0 })),
  cut: Type.Optional(Type.Literal(true)),
});
export type SessionItemFullAnswer = Static<typeof SessionItemFullAnswer>;

export interface SessionItemFullQuery {
  sessionKey: string;
  itemId: string;
  /** Absent: `result` when the item has one, else `text`, else `input`. */
  part?: ItemFullPart;
  offset?: number;
  maxChars?: number;
}

/** What a transcript reader or a harness adapter found of one item: each part it has, whole. */
export interface NativeItemFull {
  found: boolean;
  result?: string;
  input?: string;
  text?: string;
}

/** The part a query asks for, or the one an item has when it names none. */
export function itemFullPart(found: NativeItemFull, part?: ItemFullPart): ItemFullPart {
  if (part) return part;
  if (found.result !== undefined) return 'result';
  if (found.text !== undefined) return 'text';
  if (found.input !== undefined) return 'input';
  return 'result';
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;

/** One page of `whole` from `offset`: never splits a surrogate pair at either end. */
export function pageItemFull(
  base: { sessionKey: string; itemId: string; part: ItemFullPart },
  whole: string | undefined,
  offset = 0,
  maxChars: number = ITEM_FULL_LIMITS.defaultMaxChars,
): SessionItemFullAnswer {
  if (whole === undefined) return { ...base, available: false, reason: 'no_content', text: '', offset: 0, total: 0, bytes: 0 };
  let src = whole;
  let cut = false;
  if (src.length > ITEM_FULL_LIMITS.maxSourceChars) {
    let end = ITEM_FULL_LIMITS.maxSourceChars;
    if (isHigh(src.charCodeAt(end - 1))) end -= 1;
    src = src.slice(0, end);
    cut = true;
  }
  const size = Math.max(1, Math.min(Math.floor(maxChars) || ITEM_FULL_LIMITS.defaultMaxChars, ITEM_FULL_LIMITS.maxChars));
  let from = Math.max(0, Math.min(Math.floor(offset) || 0, src.length));
  if (from > 0 && from < src.length && isHigh(src.charCodeAt(from - 1))) from -= 1;
  let to = Math.min(src.length, from + size);
  if (to < src.length && to > from + 1 && isHigh(src.charCodeAt(to - 1))) to -= 1;
  return {
    ...base,
    available: true,
    text: src.slice(from, to),
    offset: from,
    total: src.length,
    bytes: Buffer.byteLength(src, 'utf8'),
    ...(to < src.length ? { next: to } : {}),
    ...(cut ? { cut: true as const } : {}),
  };
}

/** The UTF-8 size of a whole text, for `ItemSummary.full`. */
export const fullSize = (s: string): number => Buffer.byteLength(s, 'utf8');
