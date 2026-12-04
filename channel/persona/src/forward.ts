import { createHash } from 'node:crypto';
import {
  PROTOCOL_VERSION,
  parseInputSource,
  type ContentBlock,
  type Evidence,
  type InboundEnvelope,
  type ReplyRoute,
} from '@agents-io/protocol';
import { PERSONA_CHANNEL_ID } from './events.js';

export interface ForwardedParseContext {
  account: string;
  defaultManager?: string;
  defaultPushTarget?: string;
}

/**
 * Pluggable parser interface for Ingress 3 (forwarded channel messages).
 * Implementations convert raw wire payloads into typed `InboundEnvelope`s
 * (or return `null` to ignore a non-applicable frame).
 */
export interface ForwardedMessageParser {
  parse(raw: unknown, ctx: ForwardedParseContext): InboundEnvelope | null;
}

const VALID_EVIDENCE: ReadonlySet<string> = new Set<Evidence>([
  'platform_signed',
  'dkim_pass',
  'device_only',
  'none',
]);

const VALID_CONVERSATION_KINDS: ReadonlySet<string> = new Set([
  'dm',
  'group',
  'thread',
  'meeting',
  'call',
  'mail',
  'other',
]);

const VALID_ADMISSIONS: ReadonlySet<string> = new Set(['dispatch', 'observe', 'drop']);

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

function parseTimestampMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v > 1e12 ? Math.trunc(v) : Math.trunc(v * 1000);
  }
  if (typeof v === 'string' && v.trim().length > 0) {
    const n = Number(v);
    if (Number.isFinite(n)) return n > 1e12 ? Math.trunc(n) : Math.trunc(n * 1000);
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parseContentBlock(raw: unknown): ContentBlock | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const type = nonEmptyString(obj.type);
  if (!type) return null;

  switch (type) {
    case 'text':
      return typeof obj.text === 'string' ? { type: 'text', text: obj.text } : null;
    case 'image':
    case 'file':
    case 'audio': {
      const ref = nonEmptyString(obj.ref);
      const mime = nonEmptyString(obj.mime);
      if (!ref || !mime) return null;
      const name = nonEmptyString(obj.name);
      return { type, ref, mime, ...(name !== undefined ? { name } : {}) };
    }
    case 'quote': {
      if (typeof obj.text !== 'string') return null;
      const fromMessageId = nonEmptyString(obj.fromMessageId ?? obj.from_message_id);
      const declared = nonEmptyString(obj.declared);
      return {
        type: 'quote',
        text: obj.text,
        ...(fromMessageId !== undefined ? { fromMessageId } : {}),
        ...(declared !== undefined ? { declared } : {}),
      };
    }
    case 'transcript': {
      if (
        typeof obj.text !== 'string' ||
        typeof obj.startMs !== 'number' ||
        typeof obj.endMs !== 'number' ||
        typeof obj.stable !== 'boolean'
      ) {
        return null;
      }
      const speaker = nonEmptyString(obj.speaker);
      return {
        type: 'transcript',
        ...(speaker !== undefined ? { speaker } : {}),
        text: obj.text,
        startMs: obj.startMs,
        endMs: obj.endMs,
        stable: obj.stable,
      };
    }
    case 'event': {
      const name = nonEmptyString(obj.name);
      const data = asRecord(obj.data) ?? {};
      return name ? { type: 'event', name, data } : null;
    }
    case 'ref': {
      const uri = nonEmptyString(obj.uri);
      if (!uri) return null;
      const title = nonEmptyString(obj.title);
      const mime = nonEmptyString(obj.mime);
      return {
        type: 'ref',
        uri,
        ...(title !== undefined ? { title } : {}),
        ...(mime !== undefined ? { mime } : {}),
      };
    }
    default:
      return null;
  }
}

function parseContentBlocks(root: Record<string, unknown>): ContentBlock[] {
  if (Array.isArray(root.content)) {
    const blocks = root.content
      .map((item) => parseContentBlock(item))
      .filter((b): b is ContentBlock => b !== null);
    if (blocks.length > 0) return blocks;
  }
  if (typeof root.text === 'string' && root.text.length > 0) {
    return [{ type: 'text', text: root.text }];
  }
  if (typeof root.content === 'string' && root.content.length > 0) {
    return [{ type: 'text', text: root.content }];
  }
  return [{ type: 'event', name: 'forwarded', data: root }];
}

function parseEvidence(raw: unknown): Evidence {
  return typeof raw === 'string' && VALID_EVIDENCE.has(raw) ? (raw as Evidence) : 'none';
}

function parseConversationKind(raw: unknown): InboundEnvelope['conversation']['kind'] {
  return typeof raw === 'string' && VALID_CONVERSATION_KINDS.has(raw)
    ? (raw as InboundEnvelope['conversation']['kind'])
    : 'other';
}

function parseAdmission(raw: unknown): InboundEnvelope['admission'] {
  return typeof raw === 'string' && VALID_ADMISSIONS.has(raw)
    ? (raw as InboundEnvelope['admission'])
    : 'dispatch';
}

/**
 * Default parser for Ingress 3 forwarded channel messages.
 *
 * Accepts camelCase and snake_case wire fields, parsing `source` strictly through
 * `parseInputSource` so any unrecognized `source.kind` always falls back to `'unknown'`.
 */
export class DefaultForwardedMessageParser implements ForwardedMessageParser {
  parse(raw: unknown, ctx: ForwardedParseContext): InboundEnvelope | null {
    let payload: unknown = raw;
    if (typeof raw === 'string') {
      try {
        payload = JSON.parse(raw);
      } catch {
        return null;
      }
    }

    const root = asRecord(payload);
    if (!root) return null;

    // Parse typed source via protocol's parseInputSource: handles both snake_case and camelCase,
    // and guarantees any unrecognized kind always falls back to 'unknown'.
    const source = parseInputSource(root.source);

    const explicitId =
      nonEmptyString(root.id) ??
      nonEmptyString(root.message_id) ??
      nonEmptyString(root.messageId);
    const stableId =
      explicitId ??
      `sha256:${createHash('sha256').update(JSON.stringify(root)).digest('hex').slice(0, 24)}`;

    const senderObj = asRecord(root.sender);
    const channelUserId =
      nonEmptyString(root.sender) ??
      nonEmptyString(senderObj?.channelUserId) ??
      nonEmptyString(senderObj?.channel_user_id) ??
      nonEmptyString(senderObj?.id) ??
      'persona:forwarded';
    const displayName =
      nonEmptyString(senderObj?.displayName) ??
      nonEmptyString(senderObj?.display_name) ??
      nonEmptyString(senderObj?.name);
    const isBot =
      typeof senderObj?.isBot === 'boolean'
        ? senderObj.isBot
        : typeof senderObj?.is_bot === 'boolean'
          ? senderObj.is_bot
          : undefined;
    const evidence = parseEvidence(senderObj?.evidence);
    const declared = nonEmptyString(senderObj?.declared);

    const rawCause = asRecord(senderObj?.cause);
    const causeHop =
      typeof rawCause?.hop === 'number' && Number.isInteger(rawCause.hop) && rawCause.hop >= 1
        ? rawCause.hop
        : undefined;
    const causeChain = nonEmptyString(rawCause?.chain ?? rawCause?.chain_id);

    const convObj = asRecord(root.conversation);
    const threadId =
      nonEmptyString(convObj?.threadId) ??
      nonEmptyString(convObj?.thread_id) ??
      nonEmptyString(root.threadId) ??
      nonEmptyString(root.thread_id);
    const conversationId =
      nonEmptyString(convObj?.id) ??
      nonEmptyString(root.conversationId) ??
      nonEmptyString(root.conversation_id) ??
      source.conversationId ??
      source.replyTo ??
      'forwarded:default';
    const conversationKind = parseConversationKind(
      convObj?.kind ?? root.conversationKind ?? root.conversation_kind,
    );

    const defaultPushTarget = ctx.defaultPushTarget ?? 'push:owner';
    let replyRoute: ReplyRoute | null;

    if (root.replyRoute === null || root.reply_route === null) {
      replyRoute = null;
    } else {
      const explicitRoute = asRecord(root.replyRoute) ?? asRecord(root.reply_route);
      const explicitRouteConv =
        nonEmptyString(explicitRoute?.conversationId) ??
        nonEmptyString(explicitRoute?.conversation_id);
      const routeThreadId =
        nonEmptyString(explicitRoute?.threadId) ??
        nonEmptyString(explicitRoute?.thread_id) ??
        threadId;
      const replyToMessageId =
        nonEmptyString(explicitRoute?.replyToMessageId) ??
        nonEmptyString(explicitRoute?.reply_to_message_id);

      const sessionId = nonEmptyString(root.sessionId ?? root.session_id);
      const targetConvId =
        explicitRouteConv ??
        source.replyTo ??
        source.conversationId ??
        (source.machineId && sessionId ? `session:${source.machineId}/${sessionId}` : defaultPushTarget);

      replyRoute = {
        channel: PERSONA_CHANNEL_ID,
        account: ctx.account,
        conversationId: targetConvId,
        ...(routeThreadId !== undefined ? { threadId: routeThreadId } : {}),
        ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      };
    }

    const context: Record<string, string | number | boolean> = {};
    const rawContext = asRecord(root.context);
    if (rawContext) {
      for (const [k, v] of Object.entries(rawContext)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          context[k] = v;
        }
      }
    }
    if (source.title && context.title === undefined) context.title = source.title;
    if (source.machineId && context.machineId === undefined) context.machineId = source.machineId;
    if (source.manager && context.manager === undefined) context.manager = source.manager;
    if (source.chainId && context.chainId === undefined) context.chainId = source.chainId;
    if (source.hop !== undefined && context.hop === undefined) context.hop = source.hop;

    const rootMessageId = nonEmptyString(root.rootMessageId ?? root.root_message_id);
    const parentMessageId = nonEmptyString(root.parentMessageId ?? root.parent_message_id);
    const sentAt =
      parseTimestampMs(root.sentAt ?? root.sent_at ?? root.timestamp ?? root.created_at) ??
      Date.now();

    return {
      v: PROTOCOL_VERSION,
      id: `persona:forward:${stableId}`,
      channel: PERSONA_CHANNEL_ID,
      account: ctx.account,
      conversation: {
        id: conversationId,
        kind: conversationKind,
        ...(threadId !== undefined ? { threadId } : {}),
      },
      sender: {
        channelUserId,
        ...(displayName !== undefined ? { displayName } : {}),
        ...(isBot !== undefined ? { isBot } : {}),
        evidence,
        ...(declared !== undefined ? { declared } : {}),
        ...(causeHop !== undefined
          ? { cause: { hop: causeHop, ...(causeChain !== undefined ? { chain: causeChain } : {}) } }
          : {}),
      },
      content: parseContentBlocks(root),
      ...(rootMessageId !== undefined ? { rootMessageId } : {}),
      ...(parentMessageId !== undefined ? { parentMessageId } : {}),
      ...(Object.keys(context).length > 0 ? { context } : {}),
      replyRoute,
      admission: parseAdmission(root.admission),
      sentAt,
      source,
      raw,
    };
  }
}

export const defaultForwardedMessageParser: ForwardedMessageParser =
  new DefaultForwardedMessageParser();

/** Parse a forwarded message using the default parser (or a supplied custom parser). */
export function parseForwardedMessage(
  raw: unknown,
  ctx: ForwardedParseContext,
  parser: ForwardedMessageParser = defaultForwardedMessageParser,
): InboundEnvelope | null {
  return parser.parse(raw, ctx);
}
