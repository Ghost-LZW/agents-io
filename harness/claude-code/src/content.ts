import { createHash } from 'node:crypto';
import { prefaceContext, safeAttachmentLabel, safeAttachmentMime, type ContentBlock, type InputRecord, type PrefaceMemo } from '@agents-io/protocol';
import type { FileResolver, ImageResolver, SDKUserMessage } from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The CLI echoes `SDKUserMessage.uuid` back in `result.user_message_uuids`. It is typed
 * as a UUID, so an inputId that is one is used verbatim; any other id maps to a stable
 * UUID derived from it (the session keeps the reverse map).
 */
export function inputUuid(inputId: string): string {
  if (UUID_RE.test(inputId)) return inputId.toLowerCase();
  const h = createHash('sha256').update(`agents-io:input:${inputId}`).digest('hex');
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

type TextBlock = { type: 'text'; text: string };
type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
type ImageBlock = { type: 'image'; source: { type: 'base64'; media_type: ImageMime; data: string } };
export type UserBlock = TextBlock | ImageBlock;

const IMAGE_MIMES = new Set<string>(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const EVENT_JSON_MAX = 4000;

/** Label of context-only inputs (`channelContext.context`): seen in the conversation, not said to the agent. */
export const CONTEXT_LABEL = 'context, not addressed to you: recorded in the conversation; read it, do not reply to it unless the addressed input asks';

/**
 * Short structured preface naming who sent the input and from where (and that it is context, if so).
 * With a memo, conversation-wide keys are shown only when they change (`prefaceContext`).
 */
export function preface(input: InputRecord, memo?: PrefaceMemo): string {
  const o = input.origin;
  // Evidence is part of the source (decision 5): what the channel proved, or `daemon` for this daemon's own agents.
  const parts = [`from=${o.principal?.id ?? 'unknown'}`, `kind=${o.kind}`, `evidence=${o.evidence}`, `via=${o.via}`];
  if (o.declared) parts.push(`declared=${o.declared}`);
  if (o.self) parts.push('self=true');
  // Agent messages: only how far down a chain of agents this is (agent-messaging §4.5); chain ids and turn ids are not for the model.
  if (input.cause?.hop !== undefined) parts.push(`hop=${input.cause.hop}`);
  // Stamped, never truncated: the agent passes it verbatim to a host command, which checks it with `aio verify`.
  if (input.channelRef) parts.push(`ref=${refToken(input.channelRef)}`);
  // Values are JSON (strings quoted and escaped), like the Codex preface: a display name or a chat title
  // the sender chose cannot close this line and forge another sender's.
  for (const [k, v] of prefaceContext(input, memo, contextValue)) parts.push(`${k}=${v}`);
  const head = input.channelContext.context === true ? `[agents-io ${CONTEXT_LABEL}]\n` : '';
  return `${head}[agents-io input ${parts.join(' ')}]`;
}

/** The channel ref as one copyable token: bare when it has no whitespace or quotes, else JSON-quoted. */
export function refToken(ref: string): string {
  return /^[^\s"]+$/.test(ref) ? ref : JSON.stringify(ref);
}

/** A channelContext value as JSON; a long string is shortened first (the line stays one short line). */
function contextValue(v: unknown): string {
  return JSON.stringify(typeof v === 'string' ? oneLine(v) : v) ?? 'null';
}

function oneLine(s: string, max = 120): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function mmss(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export interface ConvertResult {
  blocks: UserBlock[];
  /** Human-readable reasons content was dropped or degraded. */
  notices: string[];
}

/**
 * An input's own text with every line that would read as agents-io's own (`[agents-io …`, the
 * preface and the reference frames) behind a zero-width space: only the adapter writes those lines,
 * so a sender cannot forge another sender's preface, for the model or for a reader of the transcript
 * (`promptsOf`; docs/design/session-references §3.1).
 */
export function escapeOwnLines(text: string): string {
  return text.replace(/^([^\S\n]*)\[agents-io\b/gm, '$1\u200b[agents-io');
}

/** Converts one ContentBlock to Messages API user blocks (an input's own lines that read as agents-io's escaped, `escapeOwnLines`). */
export async function convertBlock(b: ContentBlock, resolveImage?: ImageResolver, resolveFile?: FileResolver): Promise<ConvertResult> {
  const r = await convertRaw(b, resolveImage, resolveFile);
  return { ...r, blocks: r.blocks.map((u) => (u.type === 'text' ? { ...u, text: escapeOwnLines(u.text) } : u)) };
}

async function convertRaw(b: ContentBlock, resolveImage?: ImageResolver, resolveFile?: FileResolver): Promise<ConvertResult> {
  switch (b.type) {
    case 'text':
      return { blocks: [{ type: 'text', text: b.text }], notices: [] };
    case 'quote':
      return {
        blocks: [{ type: 'text', text: b.text.split('\n').map((l) => `> ${l}`).join('\n') }],
        notices: [],
      };
    case 'transcript': {
      const tag = `[${b.speaker ?? 'unknown speaker'} ${mmss(b.startMs)}-${mmss(b.endMs)}${b.stable ? '' : ' unstable'}]`;
      return { blocks: [{ type: 'text', text: `${tag} ${b.text}` }], notices: [] };
    }
    case 'ref':
      return { blocks: [{ type: 'text', text: `[ref${b.title ? ` "${b.title}"` : ''}] ${b.uri}` }], notices: [] };
    case 'event': {
      let json = JSON.stringify(b.data);
      if (json.length > EVENT_JSON_MAX) json = json.slice(0, EVENT_JSON_MAX) + '…(truncated)';
      return { blocks: [{ type: 'text', text: `[event ${b.name}] ${json}` }], notices: [] };
    }
    case 'image': {
      const safeName = safeAttachmentLabel(b.name);
      const safeMime = safeAttachmentMime(b.mime, { allowWildcard: true });
      const label = `${safeName ?? b.ref} (${safeMime})`;
      if (!resolveImage) {
        return {
          blocks: [{ type: 'text', text: `[image ${label} not shown: no image resolver configured]` }],
          notices: [`image ${label} skipped: no resolveImage option`],
        };
      }
      try {
        const r = await resolveImage(b.ref, b.mime);
        const mime = r?.mime ?? b.mime;
        if (!r || !IMAGE_MIMES.has(mime)) {
          return {
            blocks: [{ type: 'text', text: `[image ${label} not shown: unavailable]` }],
            notices: [`image ${label} skipped: ${r ? `unsupported type ${safeAttachmentMime(mime, { allowWildcard: true })}` : 'resolver returned nothing'}`],
          };
        }
        return { blocks: [{ type: 'image', source: { type: 'base64', media_type: mime as ImageMime, data: r.base64 } }], notices: [] };
      } catch (err) {
        return {
          blocks: [{ type: 'text', text: `[image ${label} not shown: resolver failed]` }],
          notices: [`image ${label} skipped: ${(err as Error).message}`],
        };
      }
    }
    case 'file':
    case 'audio': {
      const safeName = safeAttachmentLabel(b.name);
      const safeMime = safeAttachmentMime(b.mime, { allowWildcard: true });
      const label = [b.type, safeName, safeMime].filter(Boolean).join(' ');
      // A local copy lets the agent open the file with its own tools.
      const local = resolveFile ? await resolveFile(b.ref, b.mime, safeName).catch(() => undefined) : undefined;
      return {
        blocks: [{ type: 'text', text: local ? `[${label} at ${local.path}]` : `[${label} ${b.ref}]` }],
        notices: [],
      };
    }
  }
}

export interface UserMessageOpts {
  priority: 'next' | 'later';
  resolveImage?: ImageResolver;
  resolveFile?: FileResolver;
  clientComposed?: boolean;
  /** What this session already showed the model (see `preface`). */
  memo?: PrefaceMemo;
}

/** One SDKUserMessage per input, `uuid` bound to the inputId, priority always explicit. */
export async function toUserMessage(
  input: InputRecord,
  opts: UserMessageOpts,
): Promise<{ message: SDKUserMessage; notices: string[] }> {
  // The owner's own harness command (`/compact`), set only by the daemon: the text as typed, so the CLI runs it.
  if (input.channelContext.nativeCommand === true) {
    const text = input.content.map((c) => (c.type === 'text' ? c.text : '')).join('').trim();
    const message: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      priority: opts.priority,
      uuid: inputUuid(input.inputId) as SDKUserMessage['uuid'],
      timestamp: new Date().toISOString(),
    };
    return { message, notices: [] };
  }
  const blocks: UserBlock[] = [{ type: 'text', text: preface(input, opts.memo) }];
  const notices: string[] = [];
  for (const c of input.content) {
    const r = await convertBlock(c, opts.resolveImage, opts.resolveFile);
    blocks.push(...r.blocks);
    notices.push(...r.notices);
  }
  const message: SDKUserMessage = {
    type: 'user',
    message: { role: 'user', content: blocks },
    parent_tool_use_id: null,
    priority: opts.priority,
    uuid: inputUuid(input.inputId) as SDKUserMessage['uuid'],
    timestamp: new Date().toISOString(),
  };
  // Only a human origin is forwarded: peer/channel origins carry CLI-side hold semantics.
  if (input.origin.kind === 'human') message.origin = { kind: 'human' };
  if (opts.clientComposed) message.client_composed = true;
  return { message, notices };
}

/**
 * One SDKUserMessage for several inputs of one turn (the context records handed with it and the
 * addressed inputs), in their order, each behind its own preface, so every record keeps its source.
 * Claude Code runs every queued user message as a model request of its own: a turn of six records
 * made six requests one after another (b0, 2026-10-23: 2 min 26 s for a one-line answer, one of them
 * waiting 125.8 s for its first byte). One message is one request.
 *
 * The uuid is derived from all the inputIds (`inputUuid`), so the CLI's `user_message_uuids` echo
 * consumes them together. The `human` origin is stamped only when every input of the message, its
 * context included, is a person's: the stamp covers the whole message, so a bot's or the host's
 * record merged beside a person's words must not pass the CLI's isHuman() gates as theirs (fails
 * closed, as each of them alone would). A harness command (`/compact`) is never merged (the session
 * layer hands it alone); one input is `toUserMessage` unchanged.
 */
export async function toTurnMessage(
  inputs: InputRecord[],
  opts: UserMessageOpts,
): Promise<{ message: SDKUserMessage; notices: string[] }> {
  if (inputs.length === 1 || inputs.some((i) => i.channelContext.nativeCommand === true)) {
    if (inputs.length !== 1) throw new Error('a harness command runs alone, never merged with other inputs');
    return toUserMessage(inputs[0]!, opts);
  }
  if (!inputs.length) throw new Error('toTurnMessage needs at least one input');
  const blocks: UserBlock[] = [];
  const notices: string[] = [];
  for (const input of inputs) {
    const r = await toUserMessage(input, { ...opts, clientComposed: false });
    blocks.push(...(r.message.message.content as UserBlock[]));
    notices.push(...r.notices);
  }
  const message: SDKUserMessage = {
    type: 'user',
    message: { role: 'user', content: blocks },
    parent_tool_use_id: null,
    priority: opts.priority,
    uuid: inputUuid(`batch:${inputs.map((i) => i.inputId).join('\u0000')}`) as SDKUserMessage['uuid'],
    timestamp: new Date().toISOString(),
  };
  if (inputs.every((i) => i.origin.kind === 'human')) message.origin = { kind: 'human' };
  if (opts.clientComposed) message.client_composed = true;
  return { message, notices };
}
