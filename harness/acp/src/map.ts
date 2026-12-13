import { isAbsolute, relative } from 'node:path';
import { contentToCreateHunks, diffLinesToHunks, prefaceContext, safeAttachmentLabel, safeAttachmentMime, type BlobAccess, type BodyOf, type ContentBlock as AioBlock, type Decision, type DiffFilePatch, type DiffPatchOp, type InputRecord, type ItemDetail, type ItemFileChange, type ItemFileRead, type ItemSummary, type PrefaceMemo, type TurnEnd } from '@agents-io/protocol';
import type { ContentBlock, PermissionOption, StopReason, ToolCallContent } from '@agentclientprotocol/sdk';
import type { AcpToolCallView } from './flavors.js';

/*
 * The mapping between ACP and agents-io's harness contract, as pure functions: inputs to a prompt,
 * permission options to and from a `Decision`, an elicitation's answers, stop reasons to turn
 * statuses, tool calls to items. (A northbound ACP projection, core-slimming G9, reads the same
 * table the other way.)
 */

// ---- inputs -------------------------------------------------------------------

/** One-line sender context so the model knows who is talking and from where (INVARIANTS ID-2), as the Codex adapter writes it. */
export function senderPreface(input: InputRecord, memo?: PrefaceMemo): string {
  const o = input.origin;
  const parts = [`from=${o.principal?.id ?? 'unknown'}`, `kind=${o.kind}`, `evidence=${o.evidence}`, `via=${o.via}`];
  if (o.declared) parts.push(`declared=${o.declared}`);
  if (o.self) parts.push('self=true');
  if (input.cause?.hop !== undefined) parts.push(`hop=${input.cause.hop}`);
  if (input.channelRef) parts.push(`ref=${/^[^\s"]+$/.test(input.channelRef) ? input.channelRef : JSON.stringify(input.channelRef)}`);
  for (const [k, v] of prefaceContext(input, memo)) parts.push(`${k}=${v}`);
  return `[sender ${parts.join(' ')}]`;
}

/** Label of context-only inputs (`channelContext.context`): seen in the conversation, not said to the agent. */
export const CONTEXT_LABEL = '[context, not addressed to you: recorded in the conversation; read it, do not reply to it unless the addressed input asks]';

/** An input that is a harness command (`/compact`), handed to the agent as it is. */
export const isNativeCommand = (i: InputRecord) => i.channelContext.nativeCommand === true;

function blockText(b: Exclude<AioBlock, { ref: string; mime: string }>): string {
  switch (b.type) {
    case 'text':
      return b.text;
    case 'quote':
      return b.text
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n');
    case 'transcript': {
      const who = b.speaker ? `${b.speaker}: ` : '';
      return `[transcript ${Math.round(b.startMs / 1000)}s-${Math.round(b.endMs / 1000)}s${b.stable ? '' : ' unstable'}] ${who}${b.text}`;
    }
    case 'ref':
      return b.title ? `[ref ${b.title}](${b.uri})` : `[ref](${b.uri})`;
    case 'event':
      return `[event ${b.name}] ${JSON.stringify(b.data)}`;
  }
}

/** Media larger than this go as a link to their file, not inline (a message is at most 32 MiB). */
export const INLINE_MAX_BYTES = 10 * 1024 * 1024;

/** What the agent takes in a prompt beyond text (`promptCapabilities`). */
export interface PromptSupport {
  image?: boolean;
  audio?: boolean;
  embeddedContext?: boolean;
}

/**
 * A turn's inputs as one prompt: each input's preface and text-like blocks as text; images and audio
 * as content blocks when the agent takes them (`promptCapabilities`) and they are at most
 * `INLINE_MAX_BYTES`, read from the host's blob store;
 * files as a link to their local path (`resource_link`, which every agent takes). A harness command
 * (`/compact`) goes alone and as it is.
 */
export async function renderPrompt(inputs: InputRecord[], o: { blobs?: BlobAccess; support?: PromptSupport; memo?: PrefaceMemo } = {}): Promise<ContentBlock[]> {
  if (inputs.length === 1 && isNativeCommand(inputs[0]!)) {
    const cmd = inputs[0]!.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
    return [{ type: 'text', text: cmd }];
  }
  const out: ContentBlock[] = [];
  for (const input of inputs) {
    const lines: string[] = [];
    if (input.channelContext.context === true) lines.push(CONTEXT_LABEL);
    lines.push(senderPreface(input, o.memo));
    const flush = () => {
      if (lines.length) out.push({ type: 'text', text: lines.splice(0).join('\n') });
    };
    for (const b of input.content) {
      if (!('ref' in b)) {
        lines.push(blockText(b));
        continue;
      }
      const st = o.blobs ? await o.blobs.stat(b.ref).catch(() => undefined) : undefined;
      const inline = ((b.type === 'image' && o.support?.image) || (b.type === 'audio' && o.support?.audio)) && st !== undefined && st.size <= INLINE_MAX_BYTES;
      if (st && inline && o.blobs) {
        const got = await o.blobs.get(b.ref).catch(() => undefined);
        if (got) {
          flush();
          const data = Buffer.from(got.bytes).toString('base64');
          out.push(b.type === 'image' ? { type: 'image', data, mimeType: got.mime } : { type: 'audio', data, mimeType: got.mime });
          continue;
        }
      }
      if (st) {
        flush();
        const safeName = safeAttachmentLabel(b.name) ?? safeAttachmentLabel(st.name);
        const safeMime = safeAttachmentMime(b.mime, { allowWildcard: true });
        out.push({ type: 'resource_link', uri: `file://${st.path}`, name: safeName ?? b.ref, mimeType: safeMime, size: st.size });
        continue;
      }
      const safeName = safeAttachmentLabel(b.name);
      const safeMime = safeAttachmentMime(b.mime, { allowWildcard: true });
      lines.push(`[${b.type} ${safeName ?? b.ref} (${safeMime}) not available]`);
    }
    flush();
  }
  return out;
}

// ---- permissions --------------------------------------------------------------

/** The decisions a permission request's options can be answered with (`request.opened.allowedDecisions`). */
export function permissionDecisions(options: readonly PermissionOption[]): Decision['kind'][] {
  const kinds = new Set(options.map((o) => o.kind));
  const out: Decision['kind'][] = [];
  if (kinds.has('allow_once')) out.push('allow_once');
  if (kinds.has('allow_always') || kinds.has('allow_once')) out.push('allow_session');
  out.push('deny', 'native');
  return out;
}

/**
 * The answer to `session/request_permission` for `d`: the option it picks, or `cancelled` (a deny
 * when the agent offers no reject option). Never wider than asked: `allow_once` only picks a
 * one-time allow; `allow_session` picks an "always" option, else the one-time allow. A `native`
 * decision names an option (`{ optionId }`) or the outcome itself (`{ outcome: "cancelled" }`).
 * Throws for a decision that picks nothing the agent offered.
 */
export function permissionOutcome(options: readonly PermissionOption[], d: Decision): { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } {
  const pick = (...kinds: PermissionOption['kind'][]) => {
    for (const k of kinds) {
      const o = options.find((x) => x.kind === k);
      if (o) return { outcome: 'selected' as const, optionId: o.optionId };
    }
    return undefined;
  };
  switch (d.kind) {
    case 'allow_once': {
      const o = pick('allow_once');
      if (!o) throw new Error('the agent offers no one-time allow for this request');
      return o;
    }
    case 'allow_session': {
      const o = pick('allow_always', 'allow_once');
      if (!o) throw new Error('the agent offers no allow for this request');
      return o;
    }
    case 'deny':
      return pick('reject_once', 'reject_always') ?? { outcome: 'cancelled' };
    case 'native': {
      const p = d.payload as { optionId?: unknown; outcome?: unknown } | null;
      if (p && typeof p === 'object' && p.outcome === 'cancelled') return { outcome: 'cancelled' };
      if (p && typeof p === 'object' && typeof p.optionId === 'string' && options.some((o) => o.optionId === p.optionId)) return { outcome: 'selected', optionId: p.optionId };
      throw new Error(`native decision ${JSON.stringify(d.payload)} names no option of this request (${options.map((o) => o.optionId).join(', ')})`);
    }
    case 'answer':
      throw new Error('an answer is no decision for a permission request');
  }
}

/** The kind of request a tool call's permission is (`request.opened.kind`). */
export const permissionKind = (toolKind: string | undefined): 'file_change' | 'tool_approval' =>
  toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move' ? 'file_change' : 'tool_approval';

/** What a tool call of this kind may do (`request.opened.risk`). */
export function riskOf(toolKind: string | undefined): BodyOf<'request.opened'>['risk'] {
  if (toolKind === 'execute') return { writes: true, elevated: true };
  if (toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move') return { writes: true };
  if (toolKind === 'fetch') return { network: true };
  return {};
}

// ---- elicitation --------------------------------------------------------------

/**
 * Extract a validated non-secret `RequestQuestion.defaultAnswer` from a JSON Schema property
 * in ACP `elicitation/create` (`kind: 'question'`), mapping enum / `oneOf` / `anyOf` defaults
 * through the same `title ?? const` label resolution used by `choices()`.
 */
export function elicitationDefaultAnswer(
  prop: Record<string, unknown>,
  options?: ReadonlyArray<{ label: string }>,
): string | string[] | undefined {
  if (prop.format === 'password' || prop.writeOnly === true || prop.secret === true) return undefined;
  const raw = prop.default;
  if (raw === undefined || raw === null) return undefined;

  const optLabels = options && options.length > 0 ? new Set(options.map((o) => o.label)) : undefined;
  const mapScalar = (val: unknown, src: Record<string, unknown>): string | undefined => {
    const str =
      typeof val === 'string'
        ? val
        : typeof val === 'number' && Number.isFinite(val)
          ? String(val)
          : typeof val === 'boolean'
            ? String(val)
            : undefined;
    if (str === undefined || str.trim().length === 0) return undefined;
    const list = Array.isArray(src.oneOf) ? src.oneOf : Array.isArray(src.anyOf) ? src.anyOf : undefined;
    if (list) {
      const hit = (list as { const?: unknown; title?: unknown }[]).find((o) => o.const === val || o.const === str || o.title === str);
      if (!hit || typeof hit.const !== 'string') return undefined;
      const label = typeof hit.title === 'string' ? hit.title : hit.const;
      return !optLabels || optLabels.has(label) ? label : undefined;
    }
    if (Array.isArray(src.enum)) {
      if (!src.enum.includes(val) && !src.enum.includes(str)) return undefined;
      return !optLabels || optLabels.has(str) ? str : undefined;
    }
    return !optLabels || optLabels.has(str) ? str : undefined;
  };

  if (prop.type === 'array') {
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    const items = typeof prop.items === 'object' && prop.items !== null ? (prop.items as Record<string, unknown>) : {};
    const mapped: string[] = [];
    for (const v of raw) {
      const m = mapScalar(v, items);
      if (m === undefined) return undefined;
      mapped.push(m);
    }
    return mapped;
  }

  return mapScalar(raw, prop);
}

/**
 * An `answer` decision as the content of an accepted form elicitation: each property's answer in
 * its schema's type (numbers, integers, booleans from their text; a choice's label back to its
 * `const`), an array property as a list.
 */
export function elicitationContent(properties: Record<string, Record<string, unknown>>, answers: Record<string, string | string[]>): Record<string, string | number | boolean | string[]> {
  const out: Record<string, string | number | boolean | string[]> = {};
  for (const [id, raw] of Object.entries(answers)) {
    const p = properties[id];
    if (!p) continue;
    const one = Array.isArray(raw) ? (raw[0] ?? '') : raw;
    const constOf = (label: string, src: Record<string, unknown>) => {
      const list = Array.isArray(src.oneOf) ? src.oneOf : Array.isArray(src.anyOf) ? src.anyOf : [];
      const hit = (list as { const?: unknown; title?: unknown }[]).find((o) => o.title === label || o.const === label);
      return typeof hit?.const === 'string' ? hit.const : label;
    };
    switch (p.type) {
      case 'number':
      case 'integer': {
        const n = Number(one);
        if (one.trim() !== '' && Number.isFinite(n)) out[id] = p.type === 'integer' ? Math.trunc(n) : n;
        break;
      }
      case 'boolean':
        out[id] = /^(true|yes|y|1|on)$/i.test(one.trim());
        break;
      case 'array': {
        const items = (typeof p.items === 'object' && p.items !== null ? p.items : {}) as Record<string, unknown>;
        out[id] = (Array.isArray(raw) ? raw : [raw]).map((v) => constOf(v, items));
        break;
      }
      default:
        out[id] = constOf(one, p);
    }
  }
  return out;
}

// ---- turns --------------------------------------------------------------------

/**
 * How a prompt turn ended (`stopReason`) as a turn's status, and why (`end`, INVARIANTS HC-11); an unknown
 * or missing reason is `ambiguous`, with no `end`. ACP does not say who cancelled a turn: the lane names who asked.
 */
export function turnOutcome(stop: StopReason | string | null | undefined): { status: BodyOf<'turn.completed'>['status']; error?: BodyOf<'turn.completed'>['error']; end?: TurnEnd } {
  if (typeof stop !== 'string') return { status: 'ambiguous', error: { code: 'unknown_stop_reason', retryable: false, message: 'the agent answered the prompt with no stop reason' } };
  switch (stop) {
    case 'end_turn':
      return { status: 'completed', end: { reason: 'finished' } };
    case 'cancelled':
      return { status: 'interrupted', end: { reason: 'interrupted' } };
    case 'refusal':
      return { status: 'failed', error: { code: 'refusal', retryable: false, message: 'the agent refused to continue' }, end: { reason: 'declined' } };
    case 'max_tokens':
      return { status: 'failed', error: { code: 'max_tokens', retryable: false, message: 'the agent reached its token limit' }, end: { reason: 'limit', limit: 'output' } };
    case 'max_turn_requests':
      return { status: 'failed', error: { code: 'max_turn_requests', retryable: false, message: 'the agent reached its limit of model requests for one turn' }, end: { reason: 'limit', limit: 'turns' } };
    default:
      return { status: 'ambiguous', error: { code: 'unknown_stop_reason', retryable: false, message: `the agent stopped for a reason this adapter does not know: ${stop}` } };
  }
}

// ---- items --------------------------------------------------------------------

const PREVIEW = 2000;
export const clip = (s: string, n = 200) => s.length > n ? s.slice(0, n - (/^[\uDC00-\uDFFF]$/.test(s[n - 1]!) ? 2 : 1)) + '…' : s;

/** The item type of a tool call (`ItemSummary.type`), by its kind; an MCP tool or a subagent as the flavor says. */
export function itemTypeOf(call: AcpToolCallView, tool: { server: string; name: string } | undefined, subagent: boolean): ItemSummary['type'] {
  if (tool) return 'mcp_tool';
  if (subagent) return 'subagent';
  switch (call.kind) {
    case 'execute':
      return 'command';
    case 'edit':
    case 'delete':
    case 'move':
      return 'file_change';
    case 'fetch':
      return 'web_search';
    default:
      return 'tool';
  }
}

/** What a tool call's input was, in a line (the command, the path, else its JSON). */
export function inputSummary(raw: unknown, locations?: readonly { path: string }[] | null): string | undefined {
  const value = inputText(raw, locations);
  return value ? clip(value) : undefined;
}

export function inputText(raw: unknown, locations?: readonly { path: string }[] | null): string | undefined {
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    for (const k of ['command', 'cmd', 'path', 'file_path', 'url', 'query', 'pattern']) {
      const v = r[k];
      if (typeof v === 'string' && v) return v;
      if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(' ');
    }
    const s = JSON.stringify(raw);
    if (s && s !== '{}') return s;
  }
  if (typeof raw === 'string' && raw) return raw;
  if (locations?.[0]?.path) return locations[0].path;
  return undefined;
}

/** A tool call's output as an item result: the text of its content, else its raw output. */
export function resultOf(content: readonly ToolCallContent[] | null | undefined, rawOutput: unknown, isError: boolean): ItemSummary['result'] {
  return resultPreview(resultText(content, rawOutput), isError);
}

export function resultText(content: readonly ToolCallContent[] | null | undefined, rawOutput: unknown): string | undefined {
  const texts = (content ?? []).flatMap((c) => {
    if (c.type === 'content' && c.content.type === 'text') return [c.content.text];
    if (c.type === 'diff') return [`${c.path}`];
    return [];
  });
  let s = texts.length ? texts.join('\n') : undefined;
  if (s === undefined && rawOutput !== undefined && rawOutput !== null) s = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput);
  return s;
}

export function resultPreview(s: string | undefined, isError: boolean): ItemSummary['result'] {
  if (s === undefined) return undefined;
  const truncated = s.length > PREVIEW;
  return { preview: truncated ? '…' + s.slice(-PREVIEW).replace(/^[\uDC00-\uDFFF]/, '') : s, truncated, isError };
}

/** The files a tool call's diffs change, with added and removed line counts (`diff.updated`). */
export function diffFiles(content: readonly ToolCallContent[] | null | undefined): BodyOf<'diff.updated'>['files'] {
  return (content ?? []).flatMap((c) => {
    if (c.type !== 'diff') return [];
    const before = c.oldText ? c.oldText.split('\n') : [];
    const after = c.newText.split('\n');
    // Lines that are not in the other side, counted as a multiset: an estimate, not a diff.
    const count = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
    const b = count(before);
    const a = count(after);
    let added = 0;
    let removed = 0;
    for (const [l, n] of a) added += Math.max(0, n - (b.get(l) ?? 0));
    for (const [l, n] of b) removed += Math.max(0, n - (a.get(l) ?? 0));
    return [{ path: c.path, added, removed }];
  });
}

const DETAIL_MAX_FILES = 100;
const PATH_MAX = 1024;
const relAcpPath = (p: string, cwd?: string): string => {
  const s = cwd && isAbsolute(p) ? (() => { const r = relative(cwd, p); return r && r !== '..' && !r.startsWith('../') && !isAbsolute(r) ? r : p; })() : p;
  return s.length > PATH_MAX ? s.slice(0, PATH_MAX) : s;
};

/** Structured `ItemDetail` (`file` or `read`) for an ACP tool call from `kind`, `locations`, and `diff` content. */
export function detailOf(
  call: AcpToolCallView,
  locations?: readonly { path: string }[] | null,
  content?: readonly ToolCallContent[] | null,
  cwd?: string,
  includeCounts = true,
): ItemDetail | undefined {
  if (call.kind === 'edit' || call.kind === 'delete' || call.kind === 'move') {
    const op: ItemFileChange['op'] = call.kind;
    const diffs = includeCounts ? diffFiles(content) : [];
    const byPath = new Map<string, ItemFileChange>();
    for (const d of diffs) {
      if (!d.path) continue;
      const p = relAcpPath(d.path, cwd);
      const prev = byPath.get(p);
      byPath.set(p, {
        path: p,
        op,
        added: (prev?.added ?? 0) + d.added,
        removed: (prev?.removed ?? 0) + d.removed,
      });
    }
    for (const loc of locations ?? []) {
      if (!loc?.path) continue;
      const p = relAcpPath(loc.path, cwd);
      if (!byPath.has(p)) byPath.set(p, { path: p, op });
    }
    const all = [...byPath.values()];
    if (!all.length) return undefined;
    return {
      kind: 'file',
      files: all.slice(0, DETAIL_MAX_FILES),
      ...(all.length > DETAIL_MAX_FILES ? { cut: true as const } : {}),
    };
  }
  if (call.kind === 'read' || call.kind === 'search') {
    const op: ItemFileRead['op'] = call.kind;
    const seen = new Set<string>();
    const files: ItemFileRead[] = [];
    let cut = false;
    const push = (raw: string | undefined) => {
      if (!raw) return;
      const p = relAcpPath(raw, cwd);
      if (seen.has(p)) return;
      seen.add(p);
      if (files.length >= DETAIL_MAX_FILES) {
        cut = true;
        return;
      }
      files.push({ path: p, op });
    };
    for (const loc of locations ?? []) push(loc?.path);
    if (!files.length && call.rawInput && typeof call.rawInput === 'object') {
      const r = call.rawInput as Record<string, unknown>;
      const raw =
        (typeof r.file_path === 'string' && r.file_path) ||
        (typeof r.path === 'string' && r.path) ||
        undefined;
      push(raw);
    }
    return files.length ? { kind: 'read', files, ...(cut ? { cut: true as const } : {}) } : undefined;
  }
  return undefined;
}

/** A tool call's status as an item's (`pending` and `in_progress` are running). */
export const itemStatus = (s: string | null | undefined): ItemSummary['status'] => (s === 'completed' ? 'completed' : s === 'failed' ? 'failed' : 'running');

/**
 * Extract structured `DiffFilePatch[]` from ACP `ToolCallContent` `diff` blocks
 * (`{ type: 'diff', path, oldText, newText }`, feature `session.item.diff`, SI-9).
 */
export function extractAcpFilePatches(callKind: string | undefined, content: readonly ToolCallContent[] | null | undefined): DiffFilePatch[] {
  if (!content?.length) return [];
  const out: DiffFilePatch[] = [];
  for (const c of content) {
    if (c.type !== 'diff' || !c.path) continue;
    const op: DiffPatchOp =
      callKind === 'delete'
        ? 'delete'
        : callKind === 'move'
          ? 'move'
          : c.oldText == null || c.oldText === ''
            ? 'create'
            : 'edit';
    const res =
      op === 'create'
        ? contentToCreateHunks(c.newText ?? '', 'create')
        : op === 'delete'
          ? contentToCreateHunks(c.oldText ?? '', 'delete')
          : diffLinesToHunks(c.oldText ?? '', c.newText ?? '');
    out.push({ path: c.path, op, added: res.added, removed: res.removed, hunks: res.hunks });
  }
  return out;
}
