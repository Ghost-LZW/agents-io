import { createHash } from 'node:crypto';
import type { ItemSummary, SessionEvent } from '@agents-io/protocol';

export const PAGE_TEXT_BYTES = 24 * 1024;
export const PAGE_OUTPUT_BYTES = 4 * 1024;

export interface RuntimeItem {
  id: string;
  seq: number;
  ts: string;
  role: 'user' | 'assistant' | 'system';
  kind: 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'notice' | 'image';
  text?: string;
  client_msg_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
  full_size?: number;
}

export interface ItemsQueryParams {
  session_id: string;
  turns?: number;
  limit?: number;
  before_seq?: number;
  after_seq?: number;
  from_seq?: number;
  through_seq?: number;
}

export interface ItemsPage {
  items: RuntimeItem[];
  history: string;
  from_seq?: number;
  to_seq: number;
  has_more?: boolean;
  more_after?: boolean;
  more?: boolean;
}

const TOOL_MAP: Record<string, string> = {
  bash: 'Bash',
  shell: 'Bash',
  command: 'Bash',
  read: 'Read',
  read_file: 'Read',
  edit: 'Edit',
  edit_file: 'Edit',
  write: 'Write',
  write_file: 'Write',
  grep: 'Grep',
  glob: 'Glob',
  webfetch: 'WebFetch',
  web_fetch: 'WebFetch',
  websearch: 'WebSearch',
  web_search: 'WebSearch',
  todowrite: 'TodoWrite',
  todo_write: 'TodoWrite',
  agent: 'Agent',
};

/** Map generic harness tool names to the standard tool names rendered by the mobile/web apps. */
export function appToolName(name: string): string {
  const mapped = TOOL_MAP[name.toLowerCase()];
  return mapped ?? name;
}

/** Stable interaction id scoped to (runtime, session, kind, rawId). */
export function interactionId(runtimeId: string, sessionId: string, kind: string, rawId: string): string {
  const h = createHash('sha256').update(`${runtimeId}\0${sessionId}\0${kind}\0${rawId}`).digest('hex').slice(0, 24);
  return `rt_${runtimeId}_${h}`;
}

function clipUtf8(text: string, maxBytes: number): { text: string; fullSize?: number } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text };
  let cut = maxBytes;
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--;
  const clipped = buf.subarray(0, cut).toString('utf8');
  return { text: `${clipped}\n…（已截断，共 ${buf.length} 字节）`, fullSize: buf.length };
}

/** Return a page-sized view of an item (clips long text/tool output and sets `full_size`). */
export function lightItem(item: RuntimeItem): RuntimeItem {
  if (typeof item.text !== 'string') return item;
  const max = item.kind === 'tool_result' ? PAGE_OUTPUT_BYTES : PAGE_TEXT_BYTES;
  const { text, fullSize } = clipUtf8(item.text, max);
  if (fullSize === undefined) return item;
  return { ...item, text, full_size: fullSize };
}

/** Page a session's items in monotonic seq order according to `session.items` params. */
export function pageItems(
  all: readonly RuntimeItem[],
  params: Partial<ItemsQueryParams>,
  meta: { history: string; toSeq: number },
): ItemsPage {
  let slice: RuntimeItem[];
  let moreBefore = false;
  let moreAfter = false;

  if (typeof params.after_seq === 'number') {
    const after = params.after_seq;
    const matched = all.filter((i) => i.seq > after);
    const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : 200;
    if (matched.length > limit) {
      slice = matched.slice(0, limit);
      moreAfter = true;
    } else {
      slice = matched;
    }
    const toSeq = slice.length > 0 ? slice[slice.length - 1]!.seq : meta.toSeq;
    return {
      items: slice.map(lightItem),
      history: meta.history,
      from_seq: after,
      to_seq: toSeq,
      has_more: false,
      ...(moreAfter ? { more_after: true } : {}),
    };
  }

  if (typeof params.through_seq === 'number' && params.through_seq > 0) {
    const from = typeof params.from_seq === 'number' ? params.from_seq : 1;
    slice = all.filter((i) => i.seq >= from && i.seq <= params.through_seq!);
    return {
      items: slice.map(lightItem),
      history: meta.history,
      to_seq: slice.length > 0 ? slice[slice.length - 1]!.seq : meta.toSeq,
      more: false,
    };
  }

  let pool = all;
  if (typeof params.before_seq === 'number') {
    pool = all.filter((i) => i.seq < params.before_seq!);
  }

  if (typeof params.turns === 'number' && params.turns > 0) {
    let userTurns = 0;
    let startIdx = 0;
    for (let i = pool.length - 1; i >= 0; i--) {
      if (pool[i]!.role === 'user' && pool[i]!.kind === 'text') {
        userTurns++;
        if (userTurns >= params.turns) {
          startIdx = i;
          break;
        }
      }
    }
    moreBefore = startIdx > 0;
    slice = pool.slice(startIdx);
  } else {
    const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : 100;
    if (pool.length > limit) {
      moreBefore = true;
      slice = pool.slice(pool.length - limit);
    } else {
      slice = [...pool];
    }
  }

  const toSeq = slice.length > 0 ? slice[slice.length - 1]!.seq : meta.toSeq;
  return {
    items: slice.map(lightItem),
    history: meta.history,
    to_seq: toSeq,
    has_more: moreBefore,
  };
}

function itemToolName(item: ItemSummary): string {
  if (item.tool) return `${item.tool.server}.${item.tool.name}`;
  if (item.type === 'command') return 'Bash';
  if (item.type === 'file_change') return 'Edit';
  if (item.type === 'web_search') return 'WebSearch';
  return appToolName(item.title || item.type);
}

/**
 * Strip top-level attribute-free (bare) `<persona-context>...</persona-context>` snapshot/instruction
 * blocks (including nested bare blocks) and their trailing whitespace, matching Persona's
 * `compat.StripSnapshotBlocks`. Attributed blocks such as `<persona-context kind="context" ...>`
 * or `<persona-context kind="quote" ...>` are preserved intact so the Persona app can render them
 * as collapsible context cards/chips.
 */
export function stripPersonaContext(text: string): string {
  const OPEN_RE = /<persona-context(?:\s[^>]*?)?>/gu;
  const CLOSE = '</persona-context>';
  let out = '';
  let i = 0;

  while (i < text.length) {
    OPEN_RE.lastIndex = i;
    const m = OPEN_RE.exec(text);
    if (!m) {
      out += text.slice(i);
      break;
    }
    const start = m.index;
    const tag = m[0];
    const isBare = tag === '<persona-context>';

    // Find matching closing tag, tracking nested <persona-context...> openings.
    let depth = 1;
    let cursor = start + tag.length;
    let end = -1;
    while (depth > 0 && cursor < text.length) {
      OPEN_RE.lastIndex = cursor;
      const nextOpen = OPEN_RE.exec(text);
      const nextClose = text.indexOf(CLOSE, cursor);
      if (nextClose < 0) {
        // Unclosed tag: leave the remainder untouched.
        end = -1;
        break;
      }
      if (nextOpen && nextOpen.index < nextClose) {
        depth++;
        cursor = nextOpen.index + nextOpen[0].length;
      } else {
        depth--;
        cursor = nextClose + CLOSE.length;
        if (depth === 0) end = cursor;
      }
    }

    if (end < 0) {
      out += text.slice(i);
      break;
    }

    if (isBare) {
      out += text.slice(i, start);
      let after = end;
      while (after < text.length && /\s/u.test(text[after]!)) after++;
      i = after;
    } else {
      // Attributed block (kind="context", kind="quote", ...): keep whole.
      out += text.slice(i, end);
      i = end;
    }
  }

  return out;
}

/**
 * Translate a persisted agents-io `SessionEvent` into zero or more Persona runtime items.
 * Context blocks injected for the model (like `<persona-context>`) are never turned into visible chat items.
 * Pass `includeUserInputs: true` when replaying a durable session log after a restart.
 */
export function mapSessionEventToItems(
  ev: SessionEvent,
  nextSeq: () => number,
  opts: { includeUserInputs?: boolean } = {},
): RuntimeItem[] {
  const ts = new Date(ev.ts).toISOString();
  const b = ev.body;
  switch (b.t) {
    case 'input.admitted': {
      if (!opts.includeUserInputs || !b.input) return [];
      if (b.disposition === 'observe_only') return [];
      const texts = b.input.content
        .filter((c): c is Extract<typeof c, { type: 'text' }> => c.type === 'text')
        .map((c) => stripPersonaContext(c.text))
        .filter((t) => t.length > 0);
      const text = texts.join('\n').trim();
      const hasImages = b.input.content.some((c) => c.type === 'image');
      if (!text && !hasImages) return [];
      const clientMsgId =
        typeof b.input.channelContext?.clientMsgId === 'string' && b.input.channelContext.clientMsgId
          ? b.input.channelContext.clientMsgId
          : undefined;
      const seq = nextSeq();
      return [
        {
          id: `${seq}#0`,
          seq,
          ts,
          role: 'user',
          kind: 'text',
          text: text || '[image]',
          ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
        },
      ];
    }
    case 'text.snapshot': {
      if (!b.final || !b.text) return [];
      const seq = nextSeq();
      return [{ id: `${seq}#0`, seq, ts, role: 'assistant', kind: 'text', text: b.text }];
    }
    case 'item.started': {
      if (b.item.type === 'reasoning' || b.item.type === 'agent_message' || b.item.type === 'user_message') return [];
      const seq = nextSeq();
      return [
        {
          id: `${seq}#0`,
          seq,
          ts,
          role: 'assistant',
          kind: 'tool_use',
          tool_name: itemToolName(b.item),
          tool_input: b.item.inputSummary ? { summary: b.item.inputSummary } : {},
          tool_use_id: b.item.itemId,
        },
      ];
    }
    case 'item.completed': {
      if (b.item.type === 'agent_message' || b.item.type === 'user_message') return [];
      if (b.item.type === 'reasoning') {
        const text = b.item.result?.preview ?? b.item.title;
        if (!text) return [];
        const seq = nextSeq();
        return [{ id: `${seq}#0`, seq, ts, role: 'assistant', kind: 'thinking', text }];
      }
      const seq = nextSeq();
      return [
        {
          id: `${seq}#0`,
          seq,
          ts,
          role: 'assistant',
          kind: 'tool_result',
          tool_use_id: b.item.itemId,
          text: b.item.result?.preview ?? (b.item.status === 'failed' ? 'failed' : ''),
          is_error: b.item.status === 'failed' || b.item.result?.isError === true,
        },
      ];
    }
    case 'notice': {
      const seq = nextSeq();
      return [{ id: `${seq}#0`, seq, ts, role: 'system', kind: 'notice', text: b.message }];
    }
    case 'input.rejected': {
      if (b.reason === 'completed') return [];
      // Unconsumed/interrupted/failed/ambiguous follow-ups get a clear delivery notice without duplicating 'Error: interrupted'.
      if (
        b.reason === 'interrupted' ||
        b.reason === 'failed' ||
        b.reason === 'ambiguous' ||
        b.reason === 'not_consumed'
      ) {
        const seq = nextSeq();
        return [{ id: `${seq}#0`, seq, ts, role: 'system', kind: 'notice', text: 'Message not delivered.' }];
      }
      const seq = nextSeq();
      return [{ id: `${seq}#0`, seq, ts, role: 'system', kind: 'notice', text: `Error: ${b.reason}` }];
    }
    case 'turn.completed': {
      if (b.status === 'failed') {
        const seq = nextSeq();
        const detail = b.error?.message || b.error?.code || 'Turn failed';
        return [{ id: `${seq}#0`, seq, ts, role: 'system', kind: 'notice', text: `Error: ${detail}` }];
      }
      if (b.status === 'interrupted') {
        const seq = nextSeq();
        return [{ id: `${seq}#0`, seq, ts, role: 'system', kind: 'notice', text: 'Interrupted' }];
      }
      return [];
    }
    default:
      return [];
  }
}
