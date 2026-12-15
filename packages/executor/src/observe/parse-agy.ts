import { createHash } from 'node:crypto';
import { extname, isAbsolute, relative } from 'node:path';
import { countLineDiff } from '@agents-io/harness-claude-code';
import { observedEnd } from './end.js';
import { agyWake, type AgyEvent } from '../task-receipts.js';
import { AgyRuns, completeAgyNotice } from './agy-runs.js';
import { promptImages, type PromptImage, type PutBlob } from './prompt-images.js';
import {
  blockedNotice,
  commandExecution,
  clipCompactionSummary,
  parseModelContextWindow,
  peerMessageOf,
  type Body,
  type BodyOf,
  type ContentBlock,
  type ContextUsage,
  type HarnessEvent,
  type ItemDetail,
  type ItemFileChange,
  type ItemMedia,
  type ItemSummary,
  type RequestQuestion,
  withReplyModel,
} from '@agents-io/protocol';

type PlanStep = BodyOf<'plan.updated'>['steps'][number];

/*
 * Antigravity CLI (`agy`) transcript lines → session events, passively (docs/design/observe-only §15.4).
 * Reads `<agyHome>/brain/<id>/.system_generated/logs/transcript.jsonl` (steps: `USER_INPUT`,
 * `PLANNER_RESPONSE`, `GENERIC`, `ERROR_MESSAGE`, `CHECKPOINT`, `SYSTEM_MESSAGE`). Deterministic:
 * turn and item ids come from `fileKey` and `step_index`, never byte offsets (OV-6). Handles both
 * duplicate `step_index` updates (a `RUNNING` step later appended as `DONE`/`ERROR`) and out-of-order
 * parallel tool results (`step_index` matching `plannerStep + 1 + toolIdx`). Never carries raw image
 * bytes: a prompt's images go to the host's blob store (`putBlob`, HX-13) and are named by ref, the
 * rest are `ItemMedia` references.
 */

type Line = Record<string, any>;

export interface AgyParserOptions {
  /** 8 base32 characters of a hash of the native id and the transcript's file name. */
  fileKey: string;
  /** For display paths in tool summaries. */
  cwd?: string;
  /** `result.preview` length. Default 400. */
  previewChars?: number;
  /** Puts an image a prompt carried into the host's blob store (HX-13; `ClaudeParserOptions.putBlob`). */
  putBlob?: PutBlob;
  now?: () => number;
}

const TITLE_MAX = 200;
const FULL_PROMPT_MAX = 24_000;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.heif', '.bmp', '.tif', '.tiff']);
const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const ATTACHED_IMAGES_RE = /<attached_images>([\s\S]*?)<\/attached_images>/g;
const STRIP_BLOCKS: readonly RegExp[] = [
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g,
  /<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/g,
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<attached_images>[\s\S]*?<\/attached_images>/g,
];
const HARNESS_INJECTED_RE = /<(?:EPHEMERAL_MESSAGE|SYSTEM_MESSAGE|USER_SETTINGS_CHANGE|ADDITIONAL_METADATA|system-reminder|task-notification)\b/i;
const COMPACT_SUMMARY_RE = /^(?:This session is being continued\b|<CONVERSATION_SUMMARY\b)/i;
const INTERRUPTED_RE = /^(?:api error:\s*)?the stream was interrupted\.?(?:\s+please continue\b.*)?$/i;
const TIMESTAMP_HEADER_RE = /^(?:Created At: [^\r\n]*\r?\n)(?:Completed At: [^\r\n]*\r?\n)?(?:Output:\r?\n)?/;
const TRUNCATION_RE = /\n?<truncated \d+ bytes>\n?/;
const MCP_TOOL_RE = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/;
/** The model's provider blocked a response (feature `notice.blocked`): "response was blocked by content safety filters: …". */
const CONTENT_SAFETY_RE = /blocked by content safety filters?/i;
const RETRIES_RE = /Retries remaining:\s*(\d+)/i;
/** agy's sandbox stopped a command: "There were sandbox errors that may or may not be related to the failure. …". */
const SANDBOX_ERRORS_RE = /There were sandbox errors that may or may not be related to the failure\.[^\n]*/;
/** A content-safety error's own words, without agy's instructions to the model after them. */
const safetyReason = (s: string): string => s.replace(/^(?:A response attempt was |response was )/i, 'The response was ').split('\n')[0]!.replace(/\s*\[send feedback\][\s\S]*$/, '').replace(/\s*If you think this was an error,?\s*$/, '').trim();

const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
};

const clipPreview = (text: string, max: number): { preview: string; truncated: boolean } => {
  const trimmed = text.trim();
  if (trimmed.length <= max) return { preview: trimmed, truncated: false };
  return { preview: `${trimmed.slice(0, Math.max(0, max - 1))}…`, truncated: true };
};

export function isAgyRunningStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  switch (status.trim().toUpperCase()) {
    case 'RUNNING':
    case 'PENDING':
    case 'IN_PROGRESS':
    case 'QUEUED':
      return true;
    default:
      return false;
  }
}

function isAgyCancelledStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  const s = status.trim().toUpperCase();
  return s === 'CANCELLED' || s === 'CANCELED' || s === 'CORTEX_STEP_STATUS_CANCELLED' || s === 'CORTEX_STEP_STATUS_CANCELED';
}

function isAgyFailedStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  const s = status.trim().toUpperCase();
  return s === 'ERROR' || s === 'FAILED' || s === 'CORTEX_STEP_STATUS_ERROR' || s === 'CORTEX_STEP_STATUS_FAILED' || isAgyCancelledStatus(s);
}

function isAgyCompactSummary(raw: string, text: string, mediaCount: number): boolean {
  return mediaCount === 0 && (COMPACT_SUMMARY_RE.test(text) || /<CONVERSATION_SUMMARY\b/i.test(raw));
}

function isImagePath(p: string | undefined): boolean {
  if (!p) return false;
  return IMAGE_EXTS.has(extname(p).toLowerCase());
}

/** Convert a local `file://` URI or plain path to a clean path, rejecting control chars and query/fragment. */
function localMediaPath(ref: string | undefined): string | undefined {
  if (!ref) return undefined;
  let s = ref.trim();
  if (!s || /[\x00-\x1f\x7f]/.test(s)) return undefined;
  if (/^file:\/\//i.test(s)) {
    if (/[?#\\]/.test(s)) return undefined;
    try {
      const u = new URL(s);
      if (u.username || u.password || (u.hostname && u.hostname.toLowerCase() !== 'localhost')) return undefined;
      s = decodeURIComponent(u.pathname);
    } catch {
      return undefined;
    }
  }
  return s || undefined;
}

function extractStepMedia(raw: unknown, source: ItemMedia['source'], seenPaths?: Set<string>): ItemMedia[] {
  if (!Array.isArray(raw)) return [];
  const out: ItemMedia[] = [];
  const seen = seenPaths ?? new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const m = entry as Line;
    const mime = typeof m.mime_type === 'string' && m.mime_type ? m.mime_type : typeof m.mimeType === 'string' && m.mimeType ? m.mimeType : undefined;
    const path = localMediaPath(typeof m.uri === 'string' ? m.uri : typeof m.path === 'string' ? m.path : undefined);
    const isImg = (mime !== undefined && mime.toLowerCase().startsWith('image/')) || isImagePath(path);
    if (!isImg) continue;
    if (path) {
      if (seen.has(path)) continue;
      seen.add(path);
    }
    const bytes = !path && typeof m.data === 'string' && m.data.length > 0 ? Math.floor((m.data.length * 3) / 4) : undefined;
    if (!path && bytes === undefined && !mime) continue;
    out.push({ kind: 'image', source, ...(mime ? { mime } : {}), ...(path ? { path } : {}), ...(bytes !== undefined ? { bytes } : {}) });
  }
  return out;
}

/** A prompt's images as a step gives them (`extractStepMedia`'s, with their inline bytes): what `promptImages` reads. */
function stepPromptImages(raw: unknown, seen: Set<string>): PromptImage[] {
  if (!Array.isArray(raw)) return [];
  const out: PromptImage[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const m = entry as Line;
    const mime = typeof m.mime_type === 'string' && m.mime_type ? m.mime_type : typeof m.mimeType === 'string' && m.mimeType ? m.mimeType : undefined;
    const path = localMediaPath(typeof m.uri === 'string' ? m.uri : typeof m.path === 'string' ? m.path : undefined);
    if (!((mime !== undefined && mime.toLowerCase().startsWith('image/')) || isImagePath(path))) continue;
    if (path) {
      if (seen.has(path)) continue;
      seen.add(path);
    }
    const data = !path && typeof m.data === 'string' && m.data.length > 0 ? m.data : undefined;
    if (!path && !data && !mime) continue;
    out.push({ ...(mime ? { mime } : {}), ...(path ? { path } : {}), ...(data ? { data } : {}) });
  }
  return out;
}

/** Extract clean user prompt text and any `<attached_images>` paths from `USER_INPUT.content`. */
export function agyCleanUserText(raw: string): { text: string; attachedImages: string[] } {
  const attachedImages: string[] = [];
  const collectImages = (s: string) => {
    ATTACHED_IMAGES_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ATTACHED_IMAGES_RE.exec(s)) !== null) {
      for (const line of m[1]!.split('\n')) {
        const p = localMediaPath(line);
        if (p && !attachedImages.includes(p)) attachedImages.push(p);
      }
    }
  };
  collectImages(raw);
  const req = USER_REQUEST_RE.exec(raw);
  let text = req ? req[1]! : raw;
  for (const re of STRIP_BLOCKS) text = text.replace(re, '');
  return { text: text.trim(), attachedImages };
}

/** Decode a single value from agy's compact transcript `tool_calls[].args` (which JSON-encodes string values). */
export function decodeAgyArg(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  // A string clipped by the compact exporter may start with `"` and have no closing quote.
  if (trimmed.startsWith('"') && TRUNCATION_RE.test(trimmed)) {
    const head = trimmed.slice(1).split(TRUNCATION_RE)[0] ?? '';
    return head.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function decodeAgyArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) out[k] = decodeAgyArg(v);
  return out;
}

function strArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

/** Parse `update_steps` / `todo_write` tool args into `PlanStep[]`. */
export function agyPlanSteps(name: string, rawArgs: unknown): PlanStep[] | undefined {
  if (name !== 'update_steps' && name !== 'todo_write' && name !== 'TodoWrite') return undefined;
  const args = decodeAgyArgs(rawArgs);
  const rawSteps = args.steps ?? args.todos;
  const arr = typeof rawSteps === 'string' ? (() => { try { return JSON.parse(rawSteps); } catch { return undefined; } })() : rawSteps;
  if (!Array.isArray(arr) || !arr.length) return undefined;
  const steps: PlanStep[] = [];
  for (const s of arr) {
    if (!s || typeof s !== 'object') continue;
    const o = s as Record<string, unknown>;
    const text = typeof o.title === 'string' ? o.title.trim() : typeof o.content === 'string' ? o.content.trim() : typeof o.text === 'string' ? o.text.trim() : '';
    if (!text) continue;
    const rawStatus = typeof o.status === 'string' ? o.status.trim().toLowerCase() : '';
    const status: PlanStep['status'] = rawStatus === 'done' || rawStatus === 'completed' ? 'completed' : rawStatus === 'in_progress' ? 'in_progress' : 'pending';
    steps.push({ text, status });
  }
  return steps.length ? steps : undefined;
}

function stripToolTimestamps(text: string): string {
  return text.replace(TIMESTAMP_HEADER_RE, '');
}

/**
 * Rewrite-resume key for an agy transcript line (`JsonlTail`). Includes step index, type, status,
 * timestamp, and a short digest of rendered fields so an in-place status or content mutation does
 * not match an older key (triggering a clean turn replay rather than silently skipping the update).
 */
export const agyKey = (v: unknown): string | undefined => {
  const l = v as Line | null;
  if (!l || typeof l !== 'object' || typeof l.type !== 'string') return undefined;
  const idx = typeof l.step_index === 'number' ? String(l.step_index) : '?';
  const status = typeof l.status === 'string' ? l.status : '';
  const created = typeof l.created_at === 'string' ? l.created_at : '';
  const h = createHash('sha256')
    .update(JSON.stringify([l.content ?? '', l.thinking ?? '', l.error ?? '', l.tool_calls ?? null, l.media ?? null, l.model ?? '']))
    .digest('hex')
    .slice(0, 12);
  return `ag:${idx}:${l.type}:${status}:${created}:${h}`;
};

/** An agy transcript line as typed input's receipt reads it (`PaneInput`); undefined for anything else. */
export function agyInputLine(value: unknown): { k: 'prompt'; text: string } | { k: 'command'; name: string } | { k: 'compact' } | undefined {
  const v = value as Line | null;
  if (!v || typeof v !== 'object') return undefined;
  if (v.type === 'CHECKPOINT') return { k: 'compact' };
  if (v.type !== 'USER_INPUT') return undefined;
  const source = typeof v.source === 'string' ? v.source : '';
  if (source && source !== 'USER_EXPLICIT') return undefined;
  const raw = typeof v.content === 'string' ? v.content : '';
  const { text, attachedImages } = agyCleanUserText(raw);
  if (!text) return undefined;
  const mediaCount = attachedImages.length + (Array.isArray(v.media) ? v.media.length : 0);
  if (isAgyCompactSummary(raw, text, mediaCount)) return undefined;
  if (text.startsWith('/')) {
    const name = text.split(/\s+/)[0]!;
    return name === '/compact' ? { k: 'compact' } : { k: 'command', name };
  }
  return { k: 'prompt', text };
}

/** An agy transcript line that opens a turn (for `findOpening`). */
export function agyOpensTurn(value: unknown): boolean {
  const v = value as Line | null;
  if (!v || typeof v !== 'object' || v.type !== 'USER_INPUT') return false;
  const source = typeof v.source === 'string' ? v.source : '';
  const raw = typeof v.content === 'string' ? v.content : '';
  const { text, attachedImages } = agyCleanUserText(raw);
  const mediaCount = attachedImages.length + (Array.isArray(v.media) ? v.media.length : 0);
  if (isAgyCompactSummary(raw, text, mediaCount)) return false;
  if (!source || source === 'USER_EXPLICIT') {
    if (!text && mediaCount === 0 && HARNESS_INJECTED_RE.test(raw)) return false;
  }
  return true;
}

/** An agy transcript line whose tool call carries a plan (for `findOpening`). */
export function agyIsPlan(value: unknown): boolean {
  const v = value as Line | null;
  if (!v || typeof v !== 'object' || v.type !== 'PLANNER_RESPONSE' || !Array.isArray(v.tool_calls)) return false;
  return v.tool_calls.some((tc: Line) => typeof tc?.name === 'string' && agyPlanSteps(tc.name, tc.args) !== undefined);
}

export const AGY_PLAN_HINT = '"update_steps"';

function levelOf(b: Body): HarnessEvent['level'] {
  switch (b.t) {
    case 'item.started':
    case 'item.completed':
    case 'plan.updated':
    case 'diff.updated':
    case 'request.resolved':
    case 'usage':
      return 'detail';
    default:
      return 'primary';
  }
}

function audienceOf(b: Body): HarnessEvent['audience'] {
  switch (b.t) {
    case 'text.snapshot':
      return 'answer';
    case 'item.started':
    case 'item.completed':
    case 'plan.updated':
    case 'diff.updated':
      return 'commentary';
    default:
      return 'status';
  }
}

const PATH_MAX = 1024;
const clipPath = (p: string): string => (p.length > PATH_MAX ? p.slice(0, PATH_MAX) : p);
const lineCount = (s: string): number => (s ? s.replace(/\n$/, '').split('\n').length : 0);

function relPath(p: string, cwd?: string): string {
  if (!cwd || !isAbsolute(p)) return clipPath(p);
  const r = relative(cwd, p);
  return clipPath(r && r !== '..' && !r.startsWith('../') && !isAbsolute(r) ? r : p);
}

function isRawTruncated(rawArgs: unknown, ...keys: string[]): boolean {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return false;
  const r = rawArgs as Record<string, unknown>;
  for (const k of keys) {
    const v = r[k];
    if (typeof v === 'string' && TRUNCATION_RE.test(v)) return true;
  }
  return false;
}

function countUnifiedDiffOutput(text: string): { added: number; removed: number } | undefined {
  if (!text || (!text.includes('@@') && !text.includes('+++ '))) return undefined;
  let hasHeader = false;
  let added = 0;
  let removed = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('@@')) {
      hasHeader = true;
      continue;
    }
    if (!hasHeader) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return hasHeader ? { added, removed } : undefined;
}

function editCountsFromArgs(args: Record<string, unknown>, rawArgs: unknown): { added: number; removed: number } | undefined {
  // Single edit pairs: Target/Replacement, TargetContent/ReplacementContent, old_string/new_string.
  const pairs: Array<[string, string]> = [
    ['Target', 'Replacement'],
    ['TargetContent', 'ReplacementContent'],
    ['old_string', 'new_string'],
  ];
  for (const [ok, nk] of pairs) {
    if (typeof args[ok] === 'string' && typeof args[nk] === 'string') {
      if (isRawTruncated(rawArgs, ok, nk)) return undefined;
      return countLineDiff(args[ok] as string, args[nk] as string);
    }
  }
  // Multi-edit arrays: Edits, ReplacementChunks, edits.
  for (const arrKey of ['Edits', 'ReplacementChunks', 'edits']) {
    const rawArr = args[arrKey];
    if (!Array.isArray(rawArr) || rawArr.length === 0) continue;
    if (isRawTruncated(rawArgs, arrKey)) return undefined;
    let added = 0;
    let removed = 0;
    let any = false;
    for (const chunk of rawArr as Array<Record<string, unknown>>) {
      if (!chunk || typeof chunk !== 'object') continue;
      for (const [ok, nk] of pairs) {
        if (typeof chunk[ok] === 'string' && typeof chunk[nk] === 'string') {
          const d = countLineDiff(chunk[ok] as string, chunk[nk] as string);
          added += d.added;
          removed += d.removed;
          any = true;
          break;
        }
      }
    }
    if (any) return { added, removed };
  }
  return undefined;
}

/** The same command is offered on the timeline and read back by session.item.full. */
export function agyCommandInput(name: string, args: Record<string, unknown>, raw: unknown): { text: string; omitted?: number } | undefined {
  if (!/^(run_command|bash)$/i.test(name)) return undefined;
  for (const key of ['CommandLine', 'command_line', 'commandLine', 'command']) {
    const v = args[key];
    if (typeof v !== 'string') continue;
    const encoded = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)[key] : undefined;
    const cut = typeof encoded === 'string' && /<truncated (\d+) bytes>/.exec(encoded);
    if (cut) {
      const bytes = Number(cut[1]);
      return { text: v.split(TRUNCATION_RE)[0] ?? '', omitted: Number.isSafeInteger(bytes) ? bytes : 0 };
    }
    if (v.trim()) return { text: v };
  }
  return undefined;
}

interface ToolClassification {
  type: ItemSummary['type'];
  title: string;
  inputSummary?: string;
  inputBytes?: number;
  tool?: { server: string; name: string };
  readPath?: string;
  startDetail?: ItemDetail;
  completeDetail?: ItemDetail;
}

function classifyTool(name: string, args: Record<string, unknown>, rawArgs?: unknown, cwd?: string): ToolClassification {
  const low = name.toLowerCase();
  const mcp = MCP_TOOL_RE.exec(name);
  if (mcp) {
    const server = mcp[1]!;
    const toolName = mcp[2]!;
    return { type: 'mcp_tool', title: `${server}.${toolName}`, tool: { server, name: toolName } };
  }
  switch (low) {
    case 'run_command':
    case 'bash':
    case 'command_status':
    case 'send_command_input': {
      const input = agyCommandInput(name, args, rawArgs);
      const cmd = input?.text ?? strArg(args, 'CommandLine', 'command_line', 'commandLine', 'command', 'Input', 'toolSummary');
      const summary = cmd ? oneLine(cmd, 120) : undefined;
      return {
        type: 'command',
        title: cmd ? `Bash: ${oneLine(cmd, 80)}` : 'Bash',
        ...(summary ? { inputSummary: summary } : {}),
        // A compact transcript can only estimate the size until the full sibling is read.
        ...(input && (input.omitted !== undefined || summary !== input.text)
          ? { inputBytes: Buffer.byteLength(input.text, 'utf8') + (input.omitted ?? 0) } : {}),
      };
    }
    case 'write_file':
    case 'write_to_file':
    case 'write': {
      const p = strArg(args, 'Path', 'TargetFile', 'file_path', 'path');
      const op: ItemFileChange['op'] = args.Overwrite === true || args.Append === true ? 'edit' : 'create';
      let counts: { added: number; removed: number } | undefined;
      for (const k of ['Content', 'CodeContent', 'content']) {
        if (typeof args[k] === 'string') {
          if (!isRawTruncated(rawArgs, k)) counts = { added: lineCount(args[k] as string), removed: 0 };
          break;
        }
      }
      const rp = p ? relPath(p, cwd) : undefined;
      return {
        type: 'file_change',
        title: p ? `Write: ${oneLine(p, 80)}` : 'Write',
        ...(p ? { inputSummary: oneLine(p, 120) } : {}),
        ...(rp ? { startDetail: { kind: 'file', files: [{ path: rp, op }] }, completeDetail: { kind: 'file', files: [{ path: rp, op, ...(counts ?? {}) }] } } : {}),
      };
    }
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'multi_edit':
    case 'edit': {
      const p = strArg(args, 'Path', 'TargetFile', 'file_path', 'path');
      const counts = editCountsFromArgs(args, rawArgs);
      const rp = p ? relPath(p, cwd) : undefined;
      return {
        type: 'file_change',
        title: p ? `Edit: ${oneLine(p, 80)}` : 'Edit',
        ...(p ? { inputSummary: oneLine(p, 120) } : {}),
        ...(rp ? { startDetail: { kind: 'file', files: [{ path: rp, op: 'edit' }] }, completeDetail: { kind: 'file', files: [{ path: rp, op: 'edit', ...(counts ?? {}) }] } } : {}),
      };
    }
    case 'read_file':
    case 'view_file':
    case 'view_file_outline':
    case 'view_code_item':
    case 'read': {
      const p = strArg(args, 'Path', 'AbsolutePath', 'file_path', 'path');
      const detail: ItemDetail | undefined = p ? { kind: 'read', files: [{ path: relPath(p, cwd), op: 'read' }] } : undefined;
      return {
        type: 'tool',
        title: p ? `Read: ${oneLine(p, 80)}` : 'Read',
        ...(p ? { inputSummary: oneLine(p, 120), readPath: p } : {}),
        ...(detail ? { startDetail: detail, completeDetail: detail } : {}),
      };
    }
    case 'list_dir':
    case 'ls': {
      const p = strArg(args, 'DirectoryPath', 'Path', 'path');
      const detail: ItemDetail | undefined = p ? { kind: 'read', files: [{ path: relPath(p, cwd), op: 'list' }] } : undefined;
      return {
        type: 'tool',
        title: p ? `List: ${oneLine(p, 80)}` : 'List',
        ...(p ? { inputSummary: oneLine(p, 120) } : {}),
        ...(detail ? { startDetail: detail, completeDetail: detail } : {}),
      };
    }
    case 'grep_search':
    case 'grep': {
      const q = strArg(args, 'Query', 'Pattern', 'pattern');
      const p = strArg(args, 'SearchPath', 'Path', 'path');
      const summary = [q, p ? `in ${p}` : undefined].filter(Boolean).join(' ');
      const detail: ItemDetail | undefined = p ? { kind: 'read', files: [{ path: relPath(p, cwd), op: 'search' }] } : undefined;
      return {
        type: 'tool',
        title: q ? `Grep: ${oneLine(q, 80)}` : 'Grep',
        ...(summary ? { inputSummary: oneLine(summary, 120) } : {}),
        ...(detail ? { startDetail: detail, completeDetail: detail } : {}),
      };
    }
    case 'find_by_name':
    case 'glob': {
      const q = strArg(args, 'Pattern', 'pattern');
      const p = strArg(args, 'SearchDirectory', 'Path', 'path');
      const summary = [q, p ? `in ${p}` : undefined].filter(Boolean).join(' ');
      const detail: ItemDetail | undefined = p ? { kind: 'read', files: [{ path: relPath(p, cwd), op: 'search' }] } : undefined;
      return {
        type: 'tool',
        title: q ? `Glob: ${oneLine(q, 80)}` : 'Glob',
        ...(summary ? { inputSummary: oneLine(summary, 120) } : {}),
        ...(detail ? { startDetail: detail, completeDetail: detail } : {}),
      };
    }
    case 'search_web':
    case 'web_search': {
      const q = strArg(args, 'query', 'Query');
      return {
        type: 'web_search',
        title: q ? `WebSearch: ${oneLine(q, 80)}` : 'WebSearch',
        ...(q ? { inputSummary: oneLine(q, 120) } : {}),
      };
    }
    case 'read_url_content':
    case 'web_fetch': {
      const u = strArg(args, 'Url', 'url');
      return {
        type: 'web_search',
        title: u ? `WebFetch: ${oneLine(u, 80)}` : 'WebFetch',
        ...(u ? { inputSummary: oneLine(u, 120) } : {}),
      };
    }
    case 'invoke_subagent': {
      const role = strArg(args, 'Role', 'role', 'TypeName', 'type_name', 'toolSummary');
      const prompt = strArg(args, 'Prompt', 'prompt');
      const title = role && prompt ? `Subagent(${oneLine(role, 40)}): ${oneLine(prompt, 80)}` : role ? `Subagent: ${oneLine(role, 80)}` : prompt ? `Subagent: ${oneLine(prompt, 80)}` : 'Subagent';
      return {
        type: 'subagent',
        title,
        ...(prompt ? { inputSummary: oneLine(prompt, 120) } : role ? { inputSummary: oneLine(role, 120) } : {}),
        startDetail: {
          kind: 'subagent',
          ...(role ? { agentType: oneLine(role, 200) } : {}),
          ...(prompt ? { description: oneLine(prompt, 200), prompt: prompt.length > 4000 ? { text: prompt.slice(0, 4000), cut: true, bytes: Buffer.byteLength(prompt, 'utf8') } : { text: prompt } } : {}),
        } as ItemDetail,
      };
    }
    case 'send_message':
    case 'manage_subagents':
    case 'swarm':
    case 'run_workflow': {
      const detail = strArg(args, 'Description', 'action', 'Action', 'Recipient', 'brief', 'Message');
      return {
        type: name === 'run_workflow' || name === 'swarm' ? 'subagent' : 'tool',
        title: detail ? `${name}: ${oneLine(detail, 80)}` : name,
        ...(name === 'run_workflow' || name === 'swarm' ? {
          startDetail: { kind: 'subagent' as const, agentType: 'workflow', ...(detail ? { description: oneLine(detail, 200) } : {}) },
        } : {}),
        ...(detail ? { inputSummary: oneLine(detail, 120) } : {}),
      };
    }
    default: {
      const summary = strArg(args, 'toolSummary', 'Description', 'Path', 'path', 'query', 'Action', 'action');
      return {
        type: 'tool',
        title: summary ? `${name}: ${oneLine(summary, 80)}` : name || 'tool',
        ...(summary ? { inputSummary: oneLine(summary, 120) } : {}),
      };
    }
  }
}

interface OpenTool {
  item: ItemSummary;
  name?: string;
  readPath?: string;
  completeDetail?: ItemDetail;
  askQuestions?: Array<{ index: number; question: RequestQuestion }>;
}

function parseAgyAskQuestions(args: Record<string, unknown>): Array<{ index: number; question: RequestQuestion }> | undefined {
  const raw = args.questions;
  const arr = typeof raw === 'string' ? (() => { try { return JSON.parse(raw) as unknown; } catch { return undefined; } })() : raw;
  if (!Array.isArray(arr) || !arr.length) return undefined;
  const out: Array<{ index: number; question: RequestQuestion }> = [];
  arr.forEach((entry, i) => {
    if (!entry || typeof entry !== 'object') return;
    const q = entry as Record<string, unknown>;
    const text = typeof q.question === 'string' && q.question.trim() ? q.question.trim() : '';
    if (!text) return;
    const options: Array<{ label: string; description?: string }> = [];
    if (Array.isArray(q.options)) {
      for (const opt of q.options as unknown[]) {
        if (typeof opt === 'string' && opt.trim()) options.push({ label: opt.trim() });
        else if (opt && typeof opt === 'object') {
          const o = opt as Record<string, unknown>;
          const label = typeof o.label === 'string' && o.label.trim() ? o.label.trim() : '';
          const description = typeof o.description === 'string' && o.description.trim() ? o.description.trim() : undefined;
          if (label) options.push({ label, ...(description ? { description } : {}) });
        }
      }
    }
    out.push({
      index: i,
      question: {
        id: `q${i}`,
        text,
        ...(options.length ? { options } : {}),
        ...(q.is_multi_select === true || q.multiSelect === true ? { multiSelect: true } : {}),
      },
    });
  });
  return out.length ? out : undefined;
}

function parseAgyAskAnswers(
  content: string,
  questions: Array<{ index: number; question: RequestQuestion }>,
): Record<string, string | string[]> | undefined {
  const byIndex = new Map(questions.map((entry) => [entry.index, entry.question.id]));
  const answers: Record<string, string | string[]> = {};
  const re = /^A(\d+):\s*(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const idx = Number(m[1]) - 1;
    const val = m[2]!.trim();
    if (!val || !Number.isInteger(idx) || idx < 0) continue;
    const qid = byIndex.get(idx);
    if (!qid) continue;
    answers[qid] = val;
  }
  return Object.keys(answers).length ? answers : undefined;
}

/**
 * A `PLANNER_RESPONSE.content` agy's own transcript cut (`truncated_fields` naming `content`, or its
 * inline `<truncated N bytes>` marker): the item id `item-full.ts`'s `res` reader already resolves,
 * reading `transcript_full.jsonl` beside the cut transcript when there is one (docs/HOSTS.md §4.53).
 * Giving a cut reply this id, rather than none, is what lets a client fetch the whole through
 * `session.item.full` instead of only ever seeing the cut text (unlike a tool result, a reply has no
 * `item.started`/`item.completed` of its own to carry `full` sizes on, so the id on the snapshot event
 * itself is the only way to say "there is more").
 */
function agyReplyFullItemId(fileKey: string, stepIdx: number, v: Line): string | undefined {
  const marked = Array.isArray(v.truncated_fields) && v.truncated_fields.includes('content');
  const content = typeof v.content === 'string' ? v.content : '';
  if (!marked && !TRUNCATION_RE.test(content)) return undefined;
  return `ag:${fileKey}:s${stepIdx}:res`;
}

interface AgyTurn {
  turnId: string;
  /** The provider blocked a response and agy retries it: told once it is known whether it went on (`safety`). */
  safety?: { reason: string; told?: boolean };
  openStep: number;
  lastStep: number;
  /** Last emitted text per planner step (`stepIdx` → text), to deduplicate RUNNING → DONE updates without accumulating across steps. */
  emittedText: Map<number, string>;
  emittedThinking: Set<number>;
  emittedTools: Set<number>;
  completedGeneric: Set<number>;
  /** Per-step usage (`stepIdx` → token counts), summed at turn completion. */
  usageByStep: Map<number, Record<string, number>>;
  /** Latest step's single-call context occupancy paired atomically with that step's reported window (never carried across steps or guessed) and timestamp. */
  lastContext?: ContextUsage;
  /** Cumulative per-turn file counts (`diff.updated`). */
  diff?: Map<string, { added: number; removed: number }>;
}

export class AgyTranscriptParser {
  private turn: AgyTurn | undefined;
  private model = '';
  private results = 0;
  private out: HarnessEvent[] = [];
  private ts = 0;
  private seq = 0;
  // This evidence is deliberately stricter than display parsing. A primed,
  // skipped or injected step cannot bridge an explicit prompt to a wake.
  private lineageStep?: number;
  private lineageEnd?: { step: number; turnId: string };
  private wake?: AgyEvent[typeof agyWake];
  private closedThrough = -1;
  private tools = new Map<string, OpenTool>();
  private readonly background = new AgyRuns();
  /** Only the launches in the existing bounded replay window, until their matching result. */
  private readonly primed = new Map<number, ItemSummary>();
  private readonly publishRun = (item: ItemSummary, turnId?: string) => this.emit({ t: 'item.completed', item }, item.itemId, turnId);
  /** Expected `GENERIC` `step_index` → `itemId` (for out-of-order parallel tool completions). */
  private expectedTools = new Map<number, string>();
  /** Fallback FIFO queue of open tool `itemId`s. */
  private pendingQueue: string[] = [];
  /** Running `CHECKPOINT` step indices already emitted as `status: "running"`. */
  private runningCheckpoints = new Set<number>();
  /** Settled `CHECKPOINT` step indices already emitted (prevents duplicate emission on duplicate/rewritten lines). */
  private emittedCheckpoints = new Set<number>();
  /** True right after a turn ended `interrupted`, so a trailing canceled step from the same cancel does not open a second turn. */
  private lastTurnInterrupted = false;

  constructor(private readonly o: AgyParserOptions) {}

  get turnOpen(): boolean {
    return this.turn !== undefined;
  }

  get turnId(): string | undefined {
    return this.turn?.turnId;
  }

  get toolResults(): number {
    return this.results;
  }

  get modelId(): string | undefined {
    return this.model || undefined;
  }

  /** Cross-turn state before where reading starts (a reopen or first-page history import). */
  prime(value: unknown): void {
    this.breakLineage();
    const v = value as Line | null;
    if (!v || typeof v !== 'object') return;
    if (v.type === 'PLANNER_RESPONSE' && typeof v.model === 'string' && v.model.trim()) this.model = v.model.trim();
    const step = v.step_index;
    const silent = () => {};
    const at = Date.parse(v.updated_at ?? v.created_at) || 0;
    if (v.type === 'SYSTEM_MESSAGE') {
      this.background.notice(v, at, silent);
      return;
    }
    if (!Number.isSafeInteger(step)) return;
    if (v.type === 'PLANNER_RESPONSE' && Array.isArray(v.tool_calls)) {
      for (const [i, call] of v.tool_calls.entries()) {
        if (!['run_command', 'bash', 'invoke_subagent', 'swarm', 'run_workflow'].includes(call?.name)) continue;
        const tool = classifyTool(call.name, decodeAgyArgs(call.args), call.args, this.o.cwd);
        this.primed.set(step + 1 + i, {
          itemId: `ag:${this.o.fileKey}:s${step}:t${i}`, type: tool.type, title: tool.title, status: 'running', detail: tool.startDetail,
        });
      }
    }
    if (v.type === 'GENERIC') {
      const item = this.primed.get(step);
      if (isAgyRunningStatus(v.status)) {
        if (item && typeof v.content === 'string' && this.background.start(step, stripToolTimestamps(v.content), item, undefined, at, silent)) this.primed.delete(step);
      } else {
        this.primed.delete(step);
        this.background.update(step, 'completed', at, silent, '', v);
      }
    }
  }

  /** The plan line found before the opening (§4.2): only its plan, outside any turn. */
  plan(value: unknown): HarnessEvent[] {
    this.breakLineage();
    this.out = [];
    const v = value as Line | null;
    if (!v || typeof v !== 'object' || v.type !== 'PLANNER_RESPONSE' || !Array.isArray(v.tool_calls)) return this.out;
    for (const tc of v.tool_calls as Line[]) {
      const steps = typeof tc?.name === 'string' ? agyPlanSteps(tc.name, tc.args) : undefined;
      if (steps) this.emit({ t: 'plan.updated', steps });
    }
    return this.out;
  }

  // Pane idle is sampled independently of transcript writes. It can still be set
  // during a running planner step or between the last tool result and the reply.
  idle(): HarnessEvent[] {
    return [];
  }

  end(why: 'process_exited' | 'conversation_cleared'): HarnessEvent[] {
    this.breakLineage();
    this.out = [];
    this.ts = (this.o.now ?? Date.now)();
    if (why === 'process_exited') this.complete('ambiguous', { code: 'process_exited', retryable: false, message: 'the terminal agent exited' });
    else this.complete('interrupted', { code: 'conversation_cleared', retryable: false, message: 'the conversation was cleared in the terminal' });
    return this.out;
  }

  breakLineage(): void {
    this.wake = undefined;
    this.lineageEnd = undefined;
    this.lineageStep = undefined;
  }

  /** A replay can restore display state but cannot provide either side of a live wake. */
  replayLine(value: unknown): HarnessEvent[] {
    this.breakLineage();
    try {
      return this.line(value);
    } finally {
      this.breakLineage();
    }
  }

  line(value: unknown, transcriptPath?: string): HarnessEvent[] {
    // Consume even on a silent line (including an injected or duplicate input).
    const wake = this.wake;
    const ended = this.lineageEnd;
    const previous = this.lineageStep;
    this.breakLineage();
    this.out = [];
    const v = value as Line | null;
    if (!v || typeof v !== 'object' || typeof v.type !== 'string') return this.out;
    const ts = typeof v.created_at === 'string' ? Date.parse(v.created_at) : NaN;
    this.ts = Number.isFinite(ts) ? ts : (this.o.now ?? Date.now)();
    const stepIdx = typeof v.step_index === 'number' && Number.isInteger(v.step_index) && v.step_index >= 0 ? v.step_index : ++this.seq;
    if (typeof v.step_index === 'number' && v.step_index > this.seq) this.seq = v.step_index;

    // In-place rewrites may replay a settled step with a new key. Background
    // tool updates still pass through onGeneric even after their turn ended.
    if (stepIdx <= this.closedThrough && (v.type === 'PLANNER_RESPONSE' || v.type === 'USER_INPUT' || v.type === 'ERROR_MESSAGE')) return this.out;
    if (this.turn && v.type !== 'USER_INPUT') this.turn.lastStep = Math.max(this.turn.lastStep, stepIdx);
    const indexed = Number.isSafeInteger(v.step_index) && v.step_index === stepIdx &&
      (v.truncated_fields === undefined || (Array.isArray(v.truncated_fields) &&
        v.truncated_fields.every((field: unknown) => field === 'content' || field === 'thinking')));
    const model = v.source === undefined || v.source === 'MODEL';
    if (indexed && previous !== undefined && stepIdx === previous + 1 && model &&
        (v.type === 'PLANNER_RESPONSE' || v.type === 'GENERIC')) this.lineageStep = stepIdx;
    switch (v.type) {
      case 'USER_INPUT':
        this.onUserInput(v, stepIdx);
        if (indexed && v.source === 'USER_EXPLICIT' && this.out[0]?.body.t === 'turn.started') this.lineageStep = stepIdx;
        break;
      case 'PLANNER_RESPONSE': {
        this.onPlannerResponse(v, stepIdx);
        const first = this.out[0] as AgyEvent | undefined;
        if (wake && indexed && stepIdx === wake.noticeStep + 1 && model && (v.status === 'DONE' || v.status === 'RUNNING') &&
            first?.body.t === 'turn.started' && first.body.initiator === 'harness') {
          first[agyWake] = wake;
          // Only this exact planner wake can continue the explicit input's step sequence.
          this.lineageStep = stepIdx;
        }
        const last = this.out.at(-1)?.body;
        if (last?.t === 'turn.completed' && last.status === 'completed' && v.status === 'DONE' &&
            stepIdx === this.closedThrough && stepIdx === this.lineageStep) {
          this.lineageEnd = { step: stepIdx, turnId: last.turnId };
        }
        break;
      }
      case 'GENERIC':
        this.onGeneric(v, stepIdx);
        break;
      case 'ERROR_MESSAGE':
        this.onErrorMessage(v);
        break;
      case 'CHECKPOINT':
        this.onCheckpoint(v, stepIdx);
        break;
      case 'SYSTEM_MESSAGE':
        // A native job can finish after its turn. A notice alone never opens a turn.
        if (this.background.notice(v, this.ts, this.publishRun) && ended !== undefined && v.step_index === ended.step + 1 &&
            indexed && this.out.length === 1 && !this.turn && completeAgyNotice(v, transcriptPath)) {
          const receipt = this.out[0]! as AgyEvent;
          const item = receipt.body.t === 'item.completed' ? receipt.body.item : undefined;
          const jobId = item?.execution?.jobId;
          if (item?.type === 'command' && jobId && receipt.turnId === ended.turnId && item.execution?.run === 'completed') {
            receipt[agyWake] = this.wake = { noticeStep: stepIdx, itemId: item.itemId, jobId };
          }
        }
        break;
      default:
        break;
    }
    return this.out;
  }

  private openTurn(stepIdx: number, initiator: 'foreign' | 'harness'): AgyTurn {
    if (this.turn) this.complete('completed');
    this.lastTurnInterrupted = false;
    const turnId = `o:${this.o.fileKey}:s${stepIdx}`;
    const turn: AgyTurn = {
      turnId,
      openStep: stepIdx,
      lastStep: stepIdx,
      emittedText: new Map(),
      emittedThinking: new Set(),
      emittedTools: new Set(),
      completedGeneric: new Set(),
      usageByStep: new Map(),
    };
    this.turn = turn;
    this.emit({ t: 'turn.started', turnId, inputIds: [], replyRoute: null, initiator });
    return turn;
  }

  private ensureTurn(stepIdx: number, initiator: 'foreign' | 'harness'): AgyTurn {
    return this.turn ?? this.openTurn(stepIdx, initiator);
  }

  /** A prompt's images (HX-13): in the host's store as `content` blocks where `putBlob` takes them, else references (`media`). */
  private promptMedia(media: ItemMedia[], images: PromptImage[]): { media?: ItemMedia[]; content?: ContentBlock[] } {
    if (!media.length) return {};
    if (!this.o.putBlob || !images.length) return { media };
    const p = promptImages(images, this.o.putBlob);
    return { ...(p.content.length ? { content: p.content } : {}), ...(p.media.length ? { media: p.media } : {}) };
  }

  private onUserInput(v: Line, stepIdx: number): void {
    // Duplicate step_index for the same opening input (e.g. RUNNING → DONE status update): skip.
    if (this.turn?.openStep === stepIdx) return;
    const source = typeof v.source === 'string' ? v.source : '';
    const initiator: 'foreign' | 'harness' = !source || source === 'USER_EXPLICIT' ? 'foreign' : 'harness';
    const raw = typeof v.content === 'string' ? v.content : '';
    const { text, attachedImages } = agyCleanUserText(raw);
    const seenPaths = new Set<string>(attachedImages);
    const media: ItemMedia[] = [
      ...attachedImages.map((path): ItemMedia => ({ kind: 'image', path, source: 'user' })),
      ...extractStepMedia(v.media, 'user', seenPaths),
    ];
    const images: PromptImage[] = [...attachedImages.map((path) => ({ path })), ...stepPromptImages(v.media, new Set(attachedImages))];
    // Purely harness-injected metadata/reminder wrappers with no real user request are not user prompts.
    if (initiator === 'foreign' && !text && !media.length && HARNESS_INJECTED_RE.test(raw)) return;
    // A compaction summary injected as USER_INPUT is neither a person's prompt nor an assistant reply.
    if (isAgyCompactSummary(raw, text, media.length)) {
      const chars = (text || raw).trim().length;
      this.emitNotice(chars > 0 ? `compaction summary (${chars} chars)` : 'compaction summary', `summary:${this.o.fileKey}:s${stepIdx}`);
      return;
    }
    this.openTurn(stepIdx, initiator);
    // A message from another agent (agents-io's stamp or wake line): its words, and who, whatever started its turn.
    const peer = peerMessageOf(text);
    if (initiator === 'harness' && !peer) {
      // System / background-task / subagent wakes are not user prompts: emit a quiet detail notice.
      const msg = oneLine(text, TITLE_MAX) || 'a system prompt';
      this.emitNotice(msg);
      return;
    }
    const words = peer ? peer.body : text;
    const imgTag = media.length ? `[${media.length} image${media.length > 1 ? 's' : ''}]` : '';
    const title = [oneLine(words, TITLE_MAX), imgTag].filter(Boolean).join(' ') || '(empty)';
    const fullText = words && words !== title ? (words.length > FULL_PROMPT_MAX ? words.slice(0, FULL_PROMPT_MAX) : words) : undefined;
    const itemId = `user:${this.o.fileKey}:s${stepIdx}`;
    this.emit(
      {
        t: 'item.completed',
        item: {
          itemId,
          type: 'user_message',
          title,
          status: 'completed',
          ...(fullText ? { inputSummary: fullText } : {}),
          ...this.promptMedia(media, images),
          ...(peer ? { from: { kind: 'agent' as const, ...(peer.name ? { name: peer.name } : {}) } } : {}),
        },
      },
      itemId,
    );
  }

  private onPlannerResponse(v: Line, stepIdx: number): void {
    if (typeof v.model === 'string' && v.model.trim()) this.model = v.model.trim();
    const cancelled = isAgyCancelledStatus(v.status);
    // If a preceding canceled tool step already closed the turn as interrupted, a trailing canceled planner step is the same cancellation.
    if (cancelled && !this.turn && this.lastTurnInterrupted) return;
    const turn = this.ensureTurn(stepIdx, 'harness');
    this.recordUsage(turn, stepIdx, v);

    const thinking = typeof v.thinking === 'string' ? v.thinking.trim() : '';
    if (thinking && !turn.emittedThinking.has(stepIdx)) {
      turn.emittedThinking.add(stepIdx);
      const itemId = `ag:${this.o.fileKey}:s${stepIdx}:think`;
      const shown = clipPreview(thinking, 1200);
      this.emit(
        {
          t: 'item.completed',
          item: {
            itemId,
            type: 'reasoning',
            title: oneLine(thinking, 120) || 'thinking',
            status: 'completed',
            result: { preview: shown.preview, truncated: shown.truncated, isError: false },
            ...(shown.truncated ? { full: { text: Buffer.byteLength(thinking, 'utf8') } } : {}),
          },
        },
        itemId,
      );
    }

    const calls = Array.isArray(v.tool_calls) ? (v.tool_calls as Line[]).filter((c) => !!c && typeof c === 'object') : [];
    const text = typeof v.content === 'string' ? v.content.trim() : '';
    // Only a settled planner record can supply the answer. A partial write
    // with a missing or unrecognized status is still just a preview.
    const done = typeof v.status === 'string' && /^(?:CORTEX_STEP_STATUS_)?DONE$/i.test(v.status.trim());
    const failed = !cancelled && isAgyFailedStatus(v.status);
    const replyItemId = agyReplyFullItemId(this.o.fileKey, stepIdx, v);

    if (cancelled) {
      if (text && turn.emittedText.get(stepIdx) !== text) {
        turn.emittedText.set(stepIdx, text);
        this.emit({ t: 'text.snapshot', text, final: false }, replyItemId);
      }
      this.complete('interrupted');
      return;
    }

    if (failed) {
      const errText = (typeof v.error === 'string' && v.error.trim()) || text || 'planner error';
      // The provider's content safety filters blocked the response: agy tries again (its ERROR_MESSAGE says how often).
      if (CONTENT_SAFETY_RE.test(errText)) {
        if (!turn.safety) turn.safety = { reason: safetyReason(errText) };
        return;
      }
      this.complete('failed', { code: 'api_error', retryable: false, message: oneLine(errText, 300) });
      return;
    }
    // A response after a blocked one: agy went on by itself.
    if (turn.safety && !turn.safety.told) this.safety(turn, 'wentOn');

    if (calls.length > 0) {
      // Emit this step's interim text before its tool calls (never accumulated across earlier steps).
      if (text && turn.emittedText.get(stepIdx) !== text) {
        turn.emittedText.set(stepIdx, text);
        this.emit({ t: 'text.snapshot', text, final: false }, replyItemId);
      }
      if (!turn.emittedTools.has(stepIdx)) {
        turn.emittedTools.add(stepIdx);
        for (let k = 0; k < calls.length; k++) {
          const call = calls[k]!;
          const name = typeof call.name === 'string' && call.name.trim() ? call.name.trim() : 'tool';
          const args = decodeAgyArgs(call.args);
          const info = classifyTool(name, args, call.args, this.o.cwd);
          const askQuestions = name === 'ask_question' ? parseAgyAskQuestions(args) : undefined;
          const itemId = `ag:${this.o.fileKey}:s${stepIdx}:t${k}`;
          const item: ItemSummary = {
            itemId,
            type: info.type,
            title: info.title,
            status: 'running',
            ...(info.inputSummary ? { inputSummary: info.inputSummary } : {}),
            ...(info.inputBytes !== undefined ? { full: { input: info.inputBytes } } : {}),
            ...(info.tool ? { tool: info.tool } : {}),
            ...(info.startDetail ? { detail: info.startDetail } : {}),
          };
          this.tools.set(itemId, {
            item,
            name,
            ...(info.readPath ? { readPath: info.readPath } : {}),
            ...(info.completeDetail ? { completeDetail: info.completeDetail } : {}),
            ...(askQuestions ? { askQuestions } : {}),
          });
          this.expectedTools.set(stepIdx + 1 + k, itemId);
          this.pendingQueue.push(itemId);
          this.emit({ t: 'item.started', item }, itemId);
          const steps = agyPlanSteps(name, call.args);
          if (steps) this.emit({ t: 'plan.updated', steps });
        }
      }
      return;
    }

    if (text) {
      if (done) {
        turn.emittedText.set(stepIdx, text);
        this.emit({ t: 'text.snapshot', text, final: true }, replyItemId);
        this.complete('completed');
        return;
      }
      if (turn.emittedText.get(stepIdx) !== text) {
        turn.emittedText.set(stepIdx, text);
        this.emit({ t: 'text.snapshot', text, final: false }, replyItemId);
      }
      return;
    }

    // A settled planner step with no tool calls and no pending tools closes the turn cleanly.
    if (done && this.tools.size === 0) {
      this.complete('completed');
    }
  }

  private onGeneric(v: Line, stepIdx: number): void {
    const running = isAgyRunningStatus(v.status);
    const cancelled = isAgyCancelledStatus(v.status);
    const content = typeof v.content === 'string' ? stripToolTimestamps(v.content) : '';
    const failed = isAgyFailedStatus(v.status) || (typeof v.error === 'string' && !!v.error.trim());
    const updated = Date.parse(v.updated_at) || this.ts;
    const outcome = running ? undefined : cancelled ? 'killed' : failed ? 'failed' : 'completed';
    if (this.background.update(stepIdx, outcome, updated, this.publishRun, typeof v.error === 'string' && v.error ? v.error : content, v)) return;
    if (stepIdx <= this.closedThrough) return;
    if (running) {
      const id = this.expectedTools.get(stepIdx);
      const item = id ? this.tools.get(id)?.item : this.primed.get(stepIdx);
      // A normal RUNNING record stays open. Only a structured background launch releases
      // the call, and only the matching step may do so (parallel tools can finish out of order).
      if (item && this.background.start(stepIdx, content, item, this.turn?.turnId, this.ts, this.publishRun)) {
        this.primed.delete(stepIdx);
        this.expectedTools.delete(stepIdx);
        this.tools.delete(item.itemId);
        this.pendingQueue = this.pendingQueue.filter(key => key !== item.itemId);
      }
      return;
    }
    // A trailing canceled tool step after the turn was already interrupted should not open a fresh turn.
    if (cancelled && !this.turn) return;
    const turn = this.ensureTurn(stepIdx, 'harness');
    if (turn.completedGeneric.has(stepIdx)) return;
    turn.completedGeneric.add(stepIdx);
    this.results += 1;

    let itemId = this.expectedTools.get(stepIdx);
    if (itemId !== undefined) {
      this.expectedTools.delete(stepIdx);
      if (this.tools.has(itemId)) {
        const qIdx = this.pendingQueue.indexOf(itemId);
        if (qIdx >= 0) this.pendingQueue.splice(qIdx, 1);
      } else {
        itemId = undefined;
      }
    }
    if (itemId === undefined) {
      while (this.pendingQueue.length > 0) {
        const next = this.pendingQueue.shift()!;
        if (this.tools.has(next)) {
          itemId = next;
          break;
        }
      }
    }
    const open = itemId ? this.tools.get(itemId) : undefined;
    if (itemId) this.tools.delete(itemId);

    const errText = typeof v.error === 'string' && v.error.trim() ? v.error.trim() : '';
    const rawContent = content;
    const isError = !cancelled && failed;
    const isDeclined = isError && /\b(?:denied by user|user denied|rejected by user|user rejected)\b/i.test(errText || rawContent);
    const previewSource = errText || rawContent;
    const p = clipPreview(previewSource, this.o.previewChars ?? 400);

    const mediaSource: ItemMedia['source'] = open?.readPath ? 'read' : 'tool';
    const media = extractStepMedia(v.media, mediaSource);
    if (open?.readPath && isImagePath(open.readPath) && !media.some((m) => m.path === open.readPath)) {
      media.push({ kind: 'image', path: open.readPath, source: 'read' });
    }

    const finalId = itemId ?? `ag:${this.o.fileKey}:s${stepIdx}:res`;
    const baseItem: ItemSummary = open?.item ?? { itemId: finalId, type: 'tool', title: 'tool', status: 'running' };
    let detail: ItemDetail | undefined = isError || cancelled ? baseItem.detail : (open?.completeDetail ?? baseItem.detail);
    if (!isError && !cancelled && detail?.kind === 'file' && detail.files.length === 1) {
      const f = detail.files[0]!;
      if (f.added === undefined && f.removed === undefined && !TRUNCATION_RE.test(rawContent)) {
        const fromOut = countUnifiedDiffOutput(rawContent);
        if (fromOut) detail = { kind: 'file', files: [{ ...f, added: fromOut.added, removed: fromOut.removed }] };
      }
    }
    const completedItem: ItemSummary = {
      ...baseItem,
      ...(baseItem.type === 'command' && commandExecution(v) ? { execution: commandExecution(v) } : {}),
      status: cancelled ? 'skipped' : isDeclined ? 'declined' : isError ? 'failed' : 'completed',
      result: { preview: p.preview, truncated: p.truncated, isError },
      ...(media.length ? { media } : {}),
      ...(detail ? { detail } : {}),
      ...(p.truncated || TRUNCATION_RE.test(previewSource) ? { full: { ...(baseItem.full ?? {}), result: Buffer.byteLength(previewSource, 'utf8') } } : {}),
    };
    this.emit({ t: 'item.completed', item: completedItem }, finalId);
    // agy's sandbox stopped the command (feature `notice.blocked`); it says so in the result.
    const sandbox = !cancelled ? SANDBOX_ERRORS_RE.exec(rawContent) : null;
    if (sandbox) this.emit(blockedNotice({ by: 'sandbox', what: 'tool', itemId: finalId, title: completedItem.title, reason: sandbox[0].trim() }), finalId);
    if (!isError && !cancelled && open?.askQuestions?.length) {
      const answers = parseAgyAskAnswers(rawContent, open.askQuestions);
      if (answers) {
        const questions = open.askQuestions.map((entry) => entry.question);
        const requestId = `q:${this.o.fileKey}:s${stepIdx}`;
        this.emit({
          t: 'request.opened',
          requestId,
          kind: 'question',
          title: oneLine(questions[0]!.text, TITLE_MAX) || 'Question',
          risk: {},
          questions,
          allowedDecisions: [],
          allowAlways: false,
          defaultDeny: false,
        });
        this.emit({
          t: 'request.resolved',
          requestId,
          decision: { kind: 'answer', answers },
          by: { kind: 'human', where: 'terminal' },
        });
      }
    }
    if (!isError && !cancelled && detail?.kind === 'file') {
      const counted = detail.files.filter((f) => f.path && (f.added !== undefined || f.removed !== undefined));
      if (counted.length > 0) {
        const turnDiff = (turn.diff ??= new Map<string, { added: number; removed: number }>());
        let moved = false;
        for (const f of counted) {
          const fp = f.path!;
          const added = f.added ?? 0;
          const removed = f.removed ?? 0;
          const was = turnDiff.get(fp);
          turnDiff.set(fp, { added: (was?.added ?? 0) + added, removed: (was?.removed ?? 0) + removed });
          if (!was || added || removed) moved = true;
        }
        if (moved) this.emit({ t: 'diff.updated', files: [...turnDiff].slice(0, 500).map(([fp, c]) => ({ path: fp, ...c })) });
      }
    }
    if (cancelled && this.tools.size === 0) {
      this.complete('interrupted');
    }
  }

  private onErrorMessage(v: Line): void {
    const errText = (typeof v.error === 'string' && v.error.trim()) || (typeof v.content === 'string' && v.content.trim()) || 'Error';
    if (this.turn && CONTENT_SAFETY_RE.test(errText)) {
      const retries = RETRIES_RE.exec(errText);
      if (!this.turn.safety) this.turn.safety = { reason: safetyReason(errText) };
      // agy tries again: what comes next says whether it went on.
      if (retries && Number(retries[1]) > 0) return;
      this.complete('failed', { code: 'refusal', retryable: false, message: oneLine(this.turn.safety.reason, 300) });
      return;
    }
    if (isAgyCancelledStatus(v.status) || INTERRUPTED_RE.test(errText)) {
      if (this.turn) this.complete('interrupted');
      return;
    }
    if (this.turn) {
      this.complete('failed', { code: 'api_error', retryable: false, message: oneLine(errText, 300) });
    } else {
      this.emit({ t: 'notice', code: 'other', message: oneLine(errText, 300) });
    }
  }

  private onCheckpoint(v: Line, stepIdx: number): void {
    const itemId = `compaction:${this.o.fileKey}:s${stepIdx}`;
    if (isAgyRunningStatus(v.status)) {
      if (!this.runningCheckpoints.has(stepIdx) && !this.emittedCheckpoints.has(stepIdx)) {
        this.runningCheckpoints.add(stepIdx);
        this.emit({ t: 'session.compacted', scope: 'context', status: 'running', compactionId: itemId });
      }
      return;
    }
    if (this.emittedCheckpoints.has(stepIdx)) return;
    this.emittedCheckpoints.add(stepIdx);
    const errText = typeof v.error === 'string' && v.error.trim() ? v.error.trim() : '';
    const isError = errText !== '' || isAgyFailedStatus(v.status);
    if (isError) {
      this.emit({
        t: 'session.compacted',
        scope: 'context',
        status: 'failed',
        compactionId: itemId,
        error: oneLine(errText || (isAgyCancelledStatus(v.status) ? 'compaction cancelled' : 'compaction failed'), 300),
      });
      return;
    }
    const tokSrc = (v.usage && typeof v.usage === 'object' ? (v.usage as Line) : v) as Line;
    const inTok = typeof tokSrc.input_tokens === 'number' && Number.isFinite(tokSrc.input_tokens) && tokSrc.input_tokens >= 0 ? tokSrc.input_tokens : 0;
    const cacheTok = typeof tokSrc.cache_read_tokens === 'number' && Number.isFinite(tokSrc.cache_read_tokens) && tokSrc.cache_read_tokens >= 0 ? tokSrc.cache_read_tokens : 0;
    const preTokens = inTok + cacheTok > 0 ? Math.floor(inTok + cacheTok) : undefined;
    const postTokens = typeof tokSrc.output_tokens === 'number' && Number.isFinite(tokSrc.output_tokens) && tokSrc.output_tokens > 0 ? Math.floor(tokSrc.output_tokens) : undefined;
    const alreadyTruncated = Array.isArray(v.truncated_fields) && v.truncated_fields.includes('content');
    const clipped = clipCompactionSummary(typeof v.content === 'string' ? v.content : undefined, alreadyTruncated);
    this.emit({
      t: 'session.compacted',
      scope: 'context',
      status: 'completed',
      compactionId: itemId,
      ...(preTokens !== undefined ? { preTokens } : {}),
      ...(postTokens !== undefined ? { postTokens } : {}),
      ...(clipped ?? {}),
    });
    this.emit({ t: 'item.completed', item: { itemId, type: 'compaction', title: 'compacted the conversation', status: 'completed' } }, itemId);
    this.emit({ t: 'notice', code: 'compacting', message: 'the conversation was compacted' }, itemId);
    if (clipped) {
      this.emitNotice(`compaction summary (${clipped.summaryChars} chars)`, `summary:${this.o.fileKey}:s${stepIdx}`);
    }
  }

  private recordUsage(turn: AgyTurn, stepIdx: number, v: Line): void {
    const src = (v.usage && typeof v.usage === 'object' ? (v.usage as Line) : v) as Line;
    const pickNum = (...keys: string[]): number | undefined => {
      for (const k of keys) {
        const val = src[k] ?? v[k];
        if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
      }
      return undefined;
    };
    const u: Record<string, number> = {};
    const input = pickNum('input_tokens');
    const output = pickNum('output_tokens');
    const cacheRead = pickNum('cache_read_tokens', 'cache_read_input_tokens');
    const cacheWrite = pickNum('cache_write_tokens', 'cache_creation_input_tokens');
    const cacheWrite1h = pickNum('cache_write_1h_tokens');
    if (input !== undefined) u.input_tokens = input;
    if (output !== undefined) u.output_tokens = output;
    if (cacheRead !== undefined) u.cache_read_tokens = cacheRead;
    if (cacheWrite !== undefined) u.cache_write_tokens = cacheWrite;
    if (cacheWrite1h !== undefined) u.cache_write_1h_tokens = cacheWrite1h;
    const pickWin = (...keys: string[]): number | undefined => {
      for (const k of keys) {
        const val = src[k] ?? v[k];
        if (typeof val === 'number' && Number.isFinite(val) && val >= 1) return Math.round(val);
      }
      return undefined;
    };
    const harnessLimit = pickWin(
      'context_window',
      'model_context_window',
      'contextWindow',
      'context_window_size',
      'contextWindowSize',
      'modelContextWindow',
      'max_context_tokens',
      'maxContextTokens',
      'context_limit',
      'contextLimit',
    );
    const stepModel = typeof v.model === 'string' && v.model ? v.model : this.model;
    const modelLimit = harnessLimit === undefined ? parseModelContextWindow(stepModel) : undefined;
    const stepLimit = harnessLimit ?? modelLimit;
    const limitSource = harnessLimit !== undefined ? ('harness' as const) : modelLimit !== undefined ? ('model' as const) : undefined;
    if (Object.keys(u).length) {
      turn.usageByStep.set(stepIdx, u);
      let found = false;
      let total = 0;
      for (const val of [input, cacheRead, cacheWrite, cacheWrite1h]) {
        if (val !== undefined) {
          total += val;
          found = true;
        }
      }
      if (found) turn.lastContext = { used: Math.round(total), ...(stepLimit !== undefined ? { limit: stepLimit, limitSource } : {}), updatedAt: this.ts };
    }
  }

  /** The turn's blocked response, told once with how it ended: agy went on by itself, or the turn stopped on it. */
  private safety(t: AgyTurn, how: 'wentOn' | 'stopped'): void {
    if (!t.safety || t.safety.told) return;
    t.safety.told = true;
    this.emit(blockedNotice({ by: 'policy', what: 'reply', kind: 'content safety', reason: t.safety.reason, ...(how === 'wentOn' ? { remedy: 'none' as const, wentOn: true as const } : { stopped: true as const }) }));
  }

  private complete(status: 'completed' | 'interrupted' | 'failed' | 'ambiguous', error?: { code: string; retryable: boolean; message?: string }): void {
    const t = this.turn;
    if (!t) return;
    if (t.safety && !t.safety.told) {
      this.safety(t, 'stopped');
      if (status === 'completed' || error?.code === 'process_exited') (status = 'failed'), (error = { code: 'refusal', retryable: false, message: oneLine(t.safety.reason, 300) });
    }
    for (const [id, open] of this.tools) this.emit({ t: 'item.completed', item: { ...open.item, status: 'skipped' } }, id);
    this.tools.clear();
    this.expectedTools.clear();
    this.pendingQueue = [];
    this.closedThrough = Math.max(this.closedThrough, t.lastStep);
    const usage = sumUsage(t.usageByStep);
    const context = t.lastContext;
    if (usage || context) this.emit({ t: 'usage', usage: usage ?? {}, ...(context ? { context } : {}) });
    const end = observedEnd(status);
    this.emit({ t: 'turn.completed', turnId: t.turnId, status, ...(usage ? { usage } : {}), ...(error ? { error } : {}), ...(end ? { end } : {}) });
    this.lastTurnInterrupted = status === 'interrupted';
    this.turn = undefined;
  }

  private emitNotice(message: string, itemId?: string): void {
    const turnId = this.turn?.turnId;
    this.out.push({
      ts: this.ts,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(itemId !== undefined ? { itemId } : {}),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'notice', code: 'other', message },
    });
  }

  private emit(said: Body, itemId?: string, sourceTurn?: string): void {
    // What the agent wrote names the model that wrote it: the turn's, as the transcript last said it.
    const body = withReplyModel(said, this.model);
    const turnId = body.t === 'turn.started' || body.t === 'turn.completed' ? body.turnId : sourceTurn ?? this.turn?.turnId;
    this.out.push({
      ts: this.ts,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(itemId !== undefined ? { itemId } : {}),
      level: levelOf(body),
      audience: audienceOf(body),
      durability: 'durable',
      body,
    });
  }
}

function sumUsage(per: Map<number, Record<string, number>>): Record<string, number> | undefined {
  if (!per.size) return undefined;
  const sum: Record<string, number> = {};
  for (const u of per.values()) for (const [k, n] of Object.entries(u)) sum[k] = (sum[k] ?? 0) + n;
  return sum;
}
