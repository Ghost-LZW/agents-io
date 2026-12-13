import { createHash } from 'node:crypto';
import {
  commandExecution,
  inlineAgentDetail,
  prefaceContext,
  safeAttachmentLabel,
  safeAttachmentMime,
  type BodyOf,
  type ContentBlock,
  type Decision,
  type InputRecord,
  type ItemSummary,
  type PrefaceMemo,
  type RequestQuestion,
  type ResolvedBy,
} from '@agents-io/protocol';
import type {
  PersonaHubInteraction,
  PersonaHubItem,
  PersonaProvenance,
  PersonaSessionRef,
} from './client.js';

/** Format `<machine_id>/<session_id>` as the harness nativeId persisted for resume. */
export function formatNativeId(machineId: string, sessionId: string): string {
  return `${machineId}/${sessionId}`;
}

/** Parse `<machine_id>/<session_id>` into `{ machineId, sessionId }`, or `undefined` if malformed. */
export function parseNativeId(nativeId: string): PersonaSessionRef | undefined {
  const idx = nativeId.indexOf('/');
  if (idx <= 0 || idx === nativeId.length - 1) return undefined;
  const machineId = nativeId.slice(0, idx).trim();
  const sessionId = nativeId.slice(idx + 1).trim();
  if (!machineId || !sessionId) return undefined;
  return { machineId, sessionId };
}

/** Deterministic `client_msg_id` derived from turnId and inputIds for Hub idempotency. */
export function deriveClientMsgId(turnId: string, inputs: readonly InputRecord[], prefix = 'aio'): string {
  if (inputs.length === 0) return `${prefix}:${turnId}`;
  if (inputs.length === 1) return `${prefix}:${turnId}:${inputs[0]!.inputId}`;
  const digest = createHash('sha256')
    .update(inputs.map((i) => i.inputId).join('\0'))
    .digest('hex')
    .slice(0, 16);
  return `${prefix}:${turnId}:${digest}`;
}

export const CONTEXT_LABEL =
  '[context, not addressed to you: recorded in the conversation; read it, do not reply to it unless the addressed input asks]';

export const isNativeCommand = (i: InputRecord): boolean => i.channelContext.nativeCommand === true;

/** One-line sender preface mirroring the built-in harness adapters. */
export function senderPreface(input: InputRecord, memo?: PrefaceMemo): string {
  const o = input.origin;
  const parts = [`from=${o.principal?.id ?? 'unknown'}`, `kind=${o.kind}`, `evidence=${o.evidence}`, `via=${o.via}`];
  if (o.declared) parts.push(`declared=${o.declared}`);
  if (o.self) parts.push('self=true');
  if (input.cause?.hop !== undefined) parts.push(`hop=${input.cause.hop}`);
  if (input.channelRef) {
    parts.push(`ref=${/^[^\s"]+$/.test(input.channelRef) ? input.channelRef : JSON.stringify(input.channelRef)}`);
  }
  for (const [k, v] of prefaceContext(input, memo)) parts.push(`${k}=${v}`);
  return `[sender ${parts.join(' ')}]`;
}

function renderBlock(b: ContentBlock): string {
  switch (b.type) {
    case 'text':
      return b.text;
    case 'quote':
      return b.text
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
    case 'transcript': {
      const who = b.speaker ? `${b.speaker}: ` : '';
      return `[transcript ${Math.round(b.startMs / 1000)}s-${Math.round(b.endMs / 1000)}s${b.stable ? '' : ' unstable'}] ${who}${b.text}`;
    }
    case 'ref':
      return b.title ? `[ref ${b.title}](${b.uri})` : `[ref](${b.uri})`;
    case 'event':
      return `[event ${b.name}] ${JSON.stringify(b.data)}`;
    case 'image':
    case 'file':
    case 'audio': {
      const safeName = safeAttachmentLabel(b.name);
      const safeMime = safeAttachmentMime(b.mime, { allowWildcard: true });
      return `[${b.type} ${safeName ?? b.ref} (${safeMime})]`;
    }
  }
}

/** Render one or more `InputRecord`s into a single text payload for Hub `/messages`. */
export function renderInputsText(
  inputs: readonly InputRecord[],
  opts: { includePreface?: boolean; memo?: PrefaceMemo } = {},
): string {
  if (inputs.length === 1 && isNativeCommand(inputs[0]!)) {
    return inputs[0]!.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
  }
  const includePreface = opts.includePreface !== false;
  const sections: string[] = [];
  for (const input of inputs) {
    const lines: string[] = [];
    if (includePreface) {
      if (input.channelContext.context === true) lines.push(CONTEXT_LABEL);
      lines.push(senderPreface(input, opts.memo));
    }
    for (const block of input.content) {
      lines.push(renderBlock(block));
    }
    sections.push(lines.join('\n'));
  }
  return sections.join('\n\n');
}

/**
 * Extract optional `provenance` for Hub `/messages` from the turn's inputs.
 * Never emits a top-level `kind` field (Hub core derives kind from caller identity).
 */
export function extractProvenance(inputs: readonly InputRecord[]): PersonaProvenance | undefined {
  let replyTo: string | undefined;
  let chainId: string | undefined;
  let hop: number | undefined;
  let channel: PersonaProvenance['channel'];

  for (const input of inputs) {
    if (replyTo === undefined && input.source?.replyTo) replyTo = input.source.replyTo;
    if (chainId === undefined) chainId = input.source?.chainId ?? input.cause?.chain;
    if (hop === undefined) hop = input.source?.hop ?? input.cause?.hop;
    if (channel === undefined && input.source?.channel) {
      channel = {
        id: input.source.channel.id,
        kind: input.source.channel.kind,
        ...(input.source.channel.name !== undefined ? { name: input.source.channel.name } : {}),
      };
    }
  }

  if (replyTo === undefined && chainId === undefined && hop === undefined && channel === undefined) {
    return undefined;
  }
  return {
    ...(replyTo !== undefined ? { reply_to: replyTo } : {}),
    ...(chainId !== undefined ? { chain_id: chainId } : {}),
    ...(hop !== undefined ? { hop } : {}),
    ...(channel !== undefined ? { channel } : {}),
  };
}

/** Map a Hub item status string to `ItemSummary['status']`. */
export function mapItemStatus(status: string | undefined, isError?: boolean): ItemSummary['status'] {
  if (isError) return 'failed';
  switch (status?.toLowerCase()) {
    case 'running':
    case 'pending':
    case 'in_progress':
    case 'started':
      return 'running';
    case 'completed':
    case 'done':
    case 'succeeded':
    case 'ok':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'declined':
    case 'denied':
    case 'rejected':
      return 'declined';
    case 'skipped':
    case 'cancelled':
    case 'canceled':
      return 'skipped';
    default:
      return 'running';
  }
}

/** Map a Hub tool item kind/name to `ItemSummary['type']`. */
export function mapItemType(item: PersonaHubItem): ItemSummary['type'] {
  if (item.tool_server) return 'mcp_tool';
  switch (item.kind?.toLowerCase()) {
    case 'command':
    case 'bash':
    case 'shell':
      return 'command';
    case 'file_change':
    case 'edit':
    case 'write':
      return 'file_change';
    case 'mcp_tool':
      return 'mcp_tool';
    case 'workflow':
    case 'subagent':
      return 'subagent';
    case 'web_search':
      return 'web_search';
    case 'hook':
      return 'hook';
    case 'compaction':
      return 'compaction';
    case 'reasoning':
    case 'thinking':
      return 'reasoning';
    default:
      return 'tool';
  }
}

function previewString(v: unknown, maxLen = 400): string | undefined {
  if (v === undefined || v === null) return undefined;
  const raw = typeof v === 'string' ? v : JSON.stringify(v);
  if (!raw) return undefined;
  return raw.length > maxLen ? `${raw.slice(0, maxLen)}…` : raw;
}

/** Convert a Hub tool call / tool result item into an `ItemSummary`. */
export function mapHubItemToSummary(item: PersonaHubItem): ItemSummary {
  const itemId = item.tool_use_id || item.id;
  const type = mapItemType(item);
  const execution = type === 'command' ? commandExecution(item.output) : undefined;
  const tool =
    item.tool_server && item.tool_name
      ? { server: item.tool_server, name: item.tool_name }
      : undefined;
  const title = tool
    ? item.title && !item.title.startsWith(`${tool.server}.${tool.name}`)
      ? `${tool.server}.${tool.name}: ${item.title}`
      : `${tool.server}.${tool.name}`
    : item.title || item.tool_name || itemId;
  const status =
    item.kind === 'tool_result'
      ? mapItemStatus(item.status ?? (item.is_error ? 'failed' : 'completed'), item.is_error)
      : mapItemStatus(item.status, item.is_error);
  const inputSummary = item.input_summary ?? previewString(item.input, 200);
  const outputPreview =
    item.output !== undefined
      ? previewString(item.output, 1000)
      : item.kind === 'tool_result' && item.text !== undefined
        ? previewString(item.text, 1000)
        : undefined;
  return {
    itemId,
    type,
    title,
    status,
    ...(inputSummary ? { inputSummary } : {}),
    ...(type === 'subagent' ? { detail: inlineAgentDetail(item.input, item.kind?.toLowerCase() === 'workflow') } : {}),
    ...(execution ? { execution } : {}),
    ...(outputPreview !== undefined
      ? {
          result: {
            preview: outputPreview,
            truncated: outputPreview.endsWith('…') ? true : false,
            isError: Boolean(item.is_error) || status === 'failed',
          },
        }
      : {}),
    ...(tool ? { tool } : {}),
  };
}

/** Map a Hub `agent.needs_you` / pending interaction into `request.opened` body fields. */
export function mapInteractionToRequestOpened(
  interactionId: string,
  raw: PersonaHubInteraction,
): { body: BodyOf<'request.opened'>; hubKind: 'approval' | 'choice' | 'question' } {
  const rawKind = (raw.kind ?? raw.type ?? '').toLowerCase();
  const hasQuestions = Array.isArray(raw.questions) && raw.questions.length > 0;
  const hasOptions = Array.isArray(raw.options) && raw.options.length > 0;

  let kind: BodyOf<'request.opened'>['kind'];
  let hubKind: 'approval' | 'choice' | 'question';
  if (rawKind === 'question' || rawKind === 'choice' || rawKind === 'choose' || hasQuestions || hasOptions) {
    kind = 'question';
    hubKind = rawKind === 'choice' || rawKind === 'choose' || hasOptions ? 'choice' : 'question';
  } else if (rawKind === 'elicitation') {
    kind = 'elicitation';
    hubKind = 'question';
  } else if (rawKind === 'file_change' || rawKind === 'edit') {
    kind = 'file_change';
    hubKind = 'approval';
  } else if (rawKind === 'permissions') {
    kind = 'permissions';
    hubKind = 'approval';
  } else {
    kind = 'tool_approval';
    hubKind = 'approval';
  }

  let questions: RequestQuestion[] | undefined;
  if (hasQuestions) {
    questions = raw.questions!.map((q, idx) => ({
      id: q.id ?? `q${idx + 1}`,
      text: q.text ?? q.prompt ?? raw.message ?? raw.title ?? 'Please answer',
      ...(q.header ? { header: q.header } : {}),
      ...(Array.isArray(q.options) && q.options.length > 0
        ? {
            options: q.options.map((opt) => ({
              label: opt.label,
              ...(opt.description ? { description: opt.description } : {}),
            })),
          }
        : {}),
      ...(q.multi_select || q.multiSelect ? { multiSelect: true } : {}),
      ...(q.secret ? { secret: true } : {}),
    }));
  } else if (hasOptions) {
    questions = [
      {
        id: 'choice',
        text: raw.message ?? raw.title ?? 'Please choose an option',
        options: raw.options!.map((opt) => ({
          label: opt.label,
          ...(opt.description ? { description: opt.description } : {}),
        })),
      },
    ];
  }

  const allowAlways = raw.allow_always ?? raw.allowAlways ?? (hubKind === 'approval');
  const defaultDeny = raw.default_deny ?? raw.defaultDeny ?? (hubKind === 'approval');
  const allowedDecisions =
    hubKind === 'approval'
      ? allowAlways
        ? ['allow_once', 'allow_session', 'deny', 'native']
        : ['allow_once', 'deny', 'native']
      : ['answer', 'deny', 'native'];
  const inputPreview = raw.input_preview ?? raw.inputPreview ?? previewString(raw.input, 300);
  const expiresAt = raw.expires_at ?? raw.expiresAt;

  const body: BodyOf<'request.opened'> = {
    t: 'request.opened',
    requestId: interactionId,
    kind,
    title: raw.title ?? raw.message ?? raw.tool_name ?? 'Interaction requested',
    risk: raw.risk ?? {},
    ...(inputPreview ? { inputPreview } : {}),
    ...(questions ? { questions } : {}),
    allowedDecisions,
    allowAlways,
    defaultDeny,
    ...(typeof expiresAt === 'number' ? { expiresAt } : {}),
  };
  return { body, hubKind };
}

/** Map a Hub `interaction.resolved` event payload into `{ decision, by }`. */
export function mapExternalInteractionResolution(frame: Record<string, unknown>): {
  decision: Decision | null;
  by: ResolvedBy;
} {
  const rawDecision = typeof frame.decision === 'string' ? frame.decision.toLowerCase() : undefined;
  let decision: Decision | null = null;
  if (rawDecision === 'allow_once' || rawDecision === 'allow' || frame.approved === true) {
    decision = rawDecision === 'allow_session' ? { kind: 'allow_session' } : { kind: 'allow_once' };
  } else if (rawDecision === 'allow_session') {
    decision = { kind: 'allow_session' };
  } else if (rawDecision === 'deny' || rawDecision === 'denied' || frame.approved === false) {
    decision = {
      kind: 'deny',
      ...(typeof frame.message === 'string' ? { message: frame.message } : {}),
    };
  } else if (frame.answers && typeof frame.answers === 'object' && !Array.isArray(frame.answers)) {
    decision = {
      kind: 'answer',
      answers: frame.answers as Record<string, string | string[]>,
    };
  } else if (typeof frame.choice === 'string') {
    decision = { kind: 'answer', answers: { choice: frame.choice } };
  }

  const resolvedBy = typeof frame.resolved_by === 'string' ? frame.resolved_by.toLowerCase() : undefined;
  let by: ResolvedBy;
  if (resolvedBy === 'timeout') {
    by = 'timeout';
  } else if (resolvedBy === 'cancelled' || resolvedBy === 'canceled' || resolvedBy === 'runtime_cancelled') {
    by = 'runtime_cancelled';
  } else if (resolvedBy === 'auto') {
    by = { kind: 'auto' };
  } else if (resolvedBy === 'harness' || resolvedBy === 'agent') {
    by = { kind: 'harness' };
  } else {
    by = {
      kind: 'human',
      ...(typeof frame.actor_id === 'string' ? { id: frame.actor_id } : {}),
    };
  }
  return { decision, by };
}
