import { createHash } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { asyncQuestions, codexAgentUpdates, codexExecution, CODEX_POLICY_ERRORS, codexOutputBlock, codexSandboxed } from '@agents-io/harness-codex';
import type { PaneQuestion, QuestionCursor } from './codex-questions.js';
import {
  blockedNotice,
  clipCompactionSummary,
  peerMessageOf,
  type Body,
  type HarnessEvent,
  type ItemDetail,
  type ItemFileChange,
  type ItemFileRead,
  type ItemMedia,
  type ItemSender,
  type ItemSummary,
  type RequestQuestion,
  type ContentBlock,
  withReplyModel,
} from '@agents-io/protocol';
import type { ClaudeInputLine } from './parse-claude.js';
import { observedEnd } from './end.js';
import { promptImages, type PromptImage, type PutBlob } from './prompt-images.js';

/*
 * Codex rollout lines → session events, passively (docs/design/observe-only §4.4, §15.4).
 * Reads `event_msg` (`task_started`, `item_completed`, `task_complete`, `turn_aborted`, `token_count`)
 * and `turn_context` / `thread_settings_applied` / `compacted`; skips `response_item` (the model wire
 * duplicate of the same content) so each call and reply is emitted once. Deterministic: ids come from
 * the rollout's own `turn_id` / item `id` / `ordinal`, never byte offsets (OV-6).
 */

type Line = Record<string, any>;

export interface CodexParserOptions {
  /** 8 base32 characters of a hash of the native id and the rollout's file name. */
  fileKey: string;
  /** Optional working directory for shortening paths inside cwd. */
  cwd?: string;
  previewChars?: number;
  /** Puts an image a prompt carried into the host's blob store (HX-13; `ClaudeParserOptions.putBlob`). */
  putBlob?: PutBlob;
  now?: () => number;
}

const TITLE_MAX = 200;
const FULL_PROMPT_MAX = 24_000;
const BROWSER_CTX = /<in-app-browser-context>[\s\S]*?<\/in-app-browser-context>/g;
const CODEX_STRIP_BLOCKS = /<(system-reminder|environment_context|permissions instructions|collaboration_mode|INSTRUCTIONS)>[\s\S]*?<\/\1>/gi;
const CODEX_NOISE_RE = /^(?:<turn_aborted>[\s\S]*<\/turn_aborted>|# AGENTS\.md instructions for\b[\s\S]*)$/i;
const CODEX_WAKE_RE = /^<(?:task-notification|subagent_notification)\b/i;
const CODEX_SUMMARY_RE = /^(?:This session is being continued\b|Another language model started to solve this problem\b|<compaction_summary\b)/i;
const CODEX_QUESTION_REPLY_RE = /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/i;
const CODEX_SEND_USER_WRAPPER_RE = /^<(send_user_message_[a-z0-9_]+)>([\s\S]*?)<\/\1>$/i;
const SHELL_WRAP = /^\/(?:usr\/)?bin\/(?:zsh|bash|sh)\s+-[a-z]*c\s+([\s\S]+)$/;

interface CodexQuestionReplyEntry {
  question: string;
  answer: string | string[];
  callId?: string;
  index?: number;
}

type CodexWrapperParse =
  | { kind: 'question_reply'; callId?: string; entries: CodexQuestionReplyEntry[] }
  | { kind: 'wrapper_other' };

function parseQuestionItemId(raw: unknown): { callId?: string; index?: number } {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const callId = typeof parsed[1] === 'string' && parsed[1].trim() ? parsed[1].trim() : undefined;
      const idx = typeof parsed[2] === 'number' && Number.isInteger(parsed[2]) && parsed[2] >= 0 ? parsed[2] : undefined;
      return { ...(callId ? { callId } : {}), ...(idx !== undefined ? { index: idx } : {}) };
    }
  } catch {
    // Non-JSON questionItemId: fall back to positional ids.
  }
  return {};
}

function parseCodexQuestionReply(text: string): CodexWrapperParse | undefined {
  const trimmed = text.trim();
  const qMatch = CODEX_QUESTION_REPLY_RE.exec(trimmed);
  if (!qMatch) {
    return CODEX_SEND_USER_WRAPPER_RE.test(trimmed) ? { kind: 'wrapper_other' } : undefined;
  }
  const inner = qMatch[1]!.trim();
  if (!inner) return { kind: 'wrapper_other' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(inner);
  } catch {
    return { kind: 'wrapper_other' };
  }
  const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
  const entries: CodexQuestionReplyEntry[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const question = typeof obj.question === 'string' ? obj.question.trim() : typeof obj.title === 'string' ? obj.title.trim() : '';
    const answerRaw = obj.answer ?? obj.answers ?? obj.selected;
    let answer: string | string[] | undefined;
    if (typeof answerRaw === 'string') {
      answer = answerRaw.trim();
    } else if (Array.isArray(answerRaw)) {
      const list = answerRaw.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
      if (list.length) answer = list;
    }
    if (!question || answer === undefined) continue;
    const meta = parseQuestionItemId(obj.questionItemId ?? obj.question_item_id);
    entries.push({ question, answer, ...meta });
  }
  if (!entries.length) return { kind: 'wrapper_other' };
  const callIds = new Set(entries.map((e) => e.callId).filter((c): c is string => !!c));
  const callId = callIds.size === 1 ? [...callIds][0] : undefined;
  return { kind: 'question_reply', ...(callId ? { callId } : {}), entries };
}

const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
};

const clipPreview = (text: string, max: number): { preview: string; truncated: boolean } => {
  const trimmed = text.trim();
  if (trimmed.length <= max) return { preview: trimmed, truncated: false };
  return { preview: `${trimmed.slice(0, Math.max(0, max - 1))}…`, truncated: true };
};

const stripShellWrapper = (cmd: string): string => {
  const m = SHELL_WRAP.exec(cmd.trim());
  if (!m) return cmd.trim();
  let inner = m[1]!.trim();
  if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) inner = inner.slice(1, -1);
  return inner;
};

/** Rewrite-resume key for a Codex rollout line (`ordinal` when present, else timestamp+type). */
export const codexKey = (v: unknown): string | undefined => {
  const l = v as Line | null;
  if (!l || typeof l !== 'object') return undefined;
  if (typeof l.ordinal === 'number') return `ord:${l.ordinal}`;
  if (typeof l.timestamp === 'string' && typeof l.type === 'string') {
    const sub = typeof l.payload?.type === 'string' ? `:${l.payload.type}` : '';
    const id = typeof l.payload?.turn_id === 'string' ? `:${l.payload.turn_id}` : typeof l.payload?.item?.id === 'string' ? `:${l.payload.item.id}` : '';
    return `${l.timestamp}:${l.type}${sub}${id}`;
  }
  return undefined;
};

/** A Codex rollout line that opens a turn (for `findOpening`). */
export function codexOpensTurn(value: unknown): boolean {
  const v = value as Line | null;
  if (!v || typeof v !== 'object' || v.type !== 'event_msg') return false;
  const p = v.payload as Line | undefined;
  return p?.type === 'task_started';
}

const SLASH_CMD = /^(\/[A-Za-z0-9][\w:.-]*)(?:\s|$)/;

export const codexDigest = (text: string): string => createHash('sha256').update(text.replace(/\r\n?/g, '\n').trim()).digest('hex');

// Codex may attach browser and runtime context to a first prompt, or omit it from
// the recorded input. Preserve arguments of slash commands and notification-only inputs.
export function codexLaunchDigest(text: string): string {
  const plain = text.replace(BROWSER_CTX, '').replace(CODEX_STRIP_BLOCKS, '').trim();
  return codexDigest(plain || text);
}

export function codexLaunchReceipt(value: unknown): string | undefined {
  const event = value as Line | undefined;
  if (event?.type !== 'event_msg') return;
  const p = event.payload;
  const item = p?.type === 'item_completed' && p.item?.type === 'UserMessage' ? p.item :
    p?.type === 'user_message' ? p : undefined;
  if (!item) return;
  const input = codexInputLine(value);
  if (input?.k === 'prompt') return codexDigest(input.text);
  const raw = item.message ?? item.text ?? (Array.isArray(item.content)
    ? item.content.map((p: Line) => p?.text).filter((s: unknown) => typeof s === 'string').join('\n') : undefined);
  if (typeof raw === 'string' && raw.trim() && !CODEX_NOISE_RE.test(raw.trim())) return codexLaunchDigest(raw);
}

export class CodexReceipts {
  private task: { id: string; previous: string | undefined; startedAt: number; phase: 'pending' | 'open' | 'closed' } | undefined;
  private readonly seen = new Set<string>();
  private last: { digest: string; form: string } | undefined;

  get active(): string | undefined {
    return this.task?.phase === 'open' ? this.task.id : undefined;
  }

  canSubmit(turn: string): boolean {
    return this.task?.id === turn && this.task.phase !== 'pending';
  }

  read(value: unknown, offset: number, parsed: HarnessEvent[], line: ClaudeInputLine | undefined) {
    const record = value as Line | null;
    const task = this.task;
    if (record?.type !== 'event_msg' || (task && offset < task.startedAt)) return;
    const payload = record.payload;
    if (payload?.type === 'task_started') {
      if (task?.id === `o:${payload.turn_id}`) return;
      this.task = typeof payload.turn_id === 'string' && payload.turn_id
        ? { id: `o:${payload.turn_id}`, previous: task?.id, startedAt: offset, phase: 'pending' }
        : undefined;
      this.last = undefined;
      this.seen.clear();
      return;
    }
    if (!task || task.phase === 'closed') return;
    const turn = task.id;
    const opening = parsed.some(event => event.body.t === 'turn.started' && event.body.turnId === turn);
    if (opening) task.phase = 'open';
    if (parsed.some(event => event.body.t === 'turn.completed')) task.phase = 'closed';
    if (line?.k !== 'prompt' || task.phase !== 'open' || CODEX_SUMMARY_RE.test(line.text)) return;
    if ([payload.turn_id, payload.item?.turn_id].some(id => id != null && `o:${id}` !== turn)) return;
    const digest = codexDigest(line.text);
    const id = payload.item?.id ?? payload.id;
    const key = typeof id === 'string' && id ? `id:${id}` : codexKey(value);
    if (key && this.seen.has(key)) return;
    if (key) this.seen.add(key);
    if (this.last?.digest === digest && (!key || this.last.form !== payload.type)) return;
    this.last = { digest, form: payload.type };
    return { digest, opening, turn, previous: task.previous, startedAt: task.startedAt };
  }
}

/**
 * A Codex rollout line as a typed-input receipt (observe-only §5.3 step 6): matches `event_msg`
 * `item_completed` with `item.type === "UserMessage"` (and legacy `event_msg` `user_message`), plus
 * compaction records for `/compact`.
 */
export function codexInputLine(value: unknown): ClaudeInputLine | undefined {
  const v = value as Line | null;
  if (!v || typeof v !== 'object') return undefined;
  if (v.type === 'compacted') return { k: 'compact' };
  if (v.type !== 'event_msg') return undefined;
  const p = v.payload as Line | undefined;
  if (!p || typeof p !== 'object') return undefined;
  if (p.type === 'item_completed') {
    const item = p.item as Line | undefined;
    if (!item || typeof item !== 'object') return undefined;
    if (item.type === 'ContextCompaction') return { k: 'compact' };
    if (item.type !== 'UserMessage') return undefined;
    const text = extractUserPlainText(item);
    if (!text || parseCodexQuestionReply(text) !== undefined) return undefined;
    const slash = SLASH_CMD.exec(text)?.[1];
    return slash ? { k: 'command', name: slash } : { k: 'prompt', text };
  }
  if (p.type === 'user_message') {
    const raw =
      typeof p.message === 'string' && p.message.trim()
        ? p.message
        : typeof p.text === 'string' && p.text.trim()
          ? p.text
          : Array.isArray(p.content)
            ? extractUserPlainText(p)
            : '';
    const cleaned = raw.replace(BROWSER_CTX, '').replace(CODEX_STRIP_BLOCKS, '').trim();
    if (!cleaned || CODEX_NOISE_RE.test(cleaned) || CODEX_WAKE_RE.test(cleaned) || parseCodexQuestionReply(cleaned) !== undefined) return undefined;
    const slash = SLASH_CMD.exec(cleaned)?.[1];
    return slash ? { k: 'command', name: slash } : { k: 'prompt', text: cleaned };
  }
  return undefined;
}

function extractUserPlainText(item: Line): string {
  const texts: string[] = [];
  if (typeof item.text === 'string') {
    const cleaned = item.text.replace(BROWSER_CTX, '').replace(CODEX_STRIP_BLOCKS, '').trim();
    if (cleaned && !CODEX_NOISE_RE.test(cleaned)) texts.push(cleaned);
  }
  const content = Array.isArray(item.content) ? (item.content as Line[]) : [];
  for (const part of content) {
    if (!part || typeof part !== 'object' || typeof part.text !== 'string') continue;
    const cleaned = part.text.replace(BROWSER_CTX, '').replace(CODEX_STRIP_BLOCKS, '').trim();
    if (cleaned && !CODEX_NOISE_RE.test(cleaned)) texts.push(cleaned);
  }
  const plain = texts.join('\n').trim();
  if (!plain || CODEX_WAKE_RE.test(plain)) return '';
  return plain;
}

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
const DETAIL_MAX_FILES = 100;
const clipPath = (p: string): string => (p.length > PATH_MAX ? p.slice(0, PATH_MAX) : p);

function relPath(p: string, cwd?: string): string {
  if (!cwd || !isAbsolute(p)) return clipPath(p);
  const r = relative(cwd, p);
  return clipPath(r && r !== '..' && !r.startsWith('../') && !isAbsolute(r) ? r : p);
}

/** Count lines in full file content for create/delete changes (matches protocol `splitLines`). */
function countTextLines(text: string): number {
  if (!text) return 0;
  const lines = text.split('\n');
  return lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
}

/** Count added / removed lines in one file's diff or hunk body. */
function countDiffLines(diff: string): { added: number; removed: number } | undefined {
  if (!diff || !diff.trim()) return undefined;
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (
      line.startsWith('+++ ') ||
      line.startsWith('--- ') ||
      line.startsWith('@@') ||
      line.startsWith('diff --git ') ||
      line.startsWith('*** ')
    ) {
      continue;
    }
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

/** Parse Codex `apply_patch` format (`*** Add File:` / `*** Update File:` / `*** Delete File:` / `*** Move to:`) or unified diff. */
export function parseCodexPatch(patch: string, cwd?: string): ItemFileChange[] {
  if (!patch || !patch.trim()) return [];
  const files: ItemFileChange[] = [];
  const lines = patch.split('\n');
  const hasApplyPatch = lines.some(
    (l) => l.startsWith('*** Add File: ') || l.startsWith('*** Update File: ') || l.startsWith('*** Delete File: '),
  );
  if (hasApplyPatch) {
    let cur: (ItemFileChange & { added: number; removed: number }) | undefined;
    for (const line of lines) {
      if (line.startsWith('*** Add File: ')) {
        cur = { path: relPath(line.slice(14).trim(), cwd), op: 'create', added: 0, removed: 0 };
        files.push(cur);
      } else if (line.startsWith('*** Update File: ')) {
        cur = { path: relPath(line.slice(17).trim(), cwd), op: 'edit', added: 0, removed: 0 };
        files.push(cur);
      } else if (line.startsWith('*** Delete File: ')) {
        cur = { path: relPath(line.slice(17).trim(), cwd), op: 'delete', added: 0, removed: 0 };
        files.push(cur);
      } else if (line.startsWith('*** Move to: ') && cur) {
        cur.op = 'move';
        cur.to = relPath(line.slice(13).trim(), cwd);
      } else if (line.startsWith('*** ') || line.startsWith('@@')) {
        continue;
      } else if (cur) {
        if (line.startsWith('+')) cur.added++;
        else if (line.startsWith('-')) cur.removed++;
      }
    }
    return files;
  }
  // Unified diff fallback.
  let cur: (ItemFileChange & { added: number; removed: number }) | undefined;
  let pendingFrom: string | undefined;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.*) b\/(.*)$/);
      cur = { path: relPath(m?.[2] ?? line.slice(11).trim(), cwd), op: 'edit', added: 0, removed: 0 };
      pendingFrom = undefined;
      files.push(cur);
      continue;
    }
    if (line.startsWith('--- ')) {
      pendingFrom = line.slice(4).trim();
      if (cur && pendingFrom === '/dev/null') cur.op = 'create';
      continue;
    }
    if (line.startsWith('+++ ')) {
      const to = line.slice(4).trim();
      if (!cur) {
        const raw = to === '/dev/null' ? (pendingFrom ?? '').replace(/^a\//, '') : to.replace(/^b\//, '');
        if (raw) {
          cur = {
            path: relPath(raw, cwd),
            op: to === '/dev/null' ? 'delete' : pendingFrom === '/dev/null' ? 'create' : 'edit',
            added: 0,
            removed: 0,
          };
          files.push(cur);
        }
      } else if (to === '/dev/null') {
        cur.op = 'delete';
      } else {
        cur.path = relPath(to.replace(/^b\//, ''), cwd);
      }
      continue;
    }
    if (!cur || line.startsWith('@@')) continue;
    if (line.startsWith('+')) cur.added++;
    else if (line.startsWith('-')) cur.removed++;
  }
  return files;
}

function fileOpOfKind(kind: unknown): { op: ItemFileChange['op']; to?: string } {
  if (typeof kind === 'string') {
    const k = kind.toLowerCase();
    if (k === 'add' || k === 'create') return { op: 'create' };
    if (k === 'delete' || k === 'remove') return { op: 'delete' };
    if (k === 'move' || k === 'rename') return { op: 'move' };
    return { op: 'edit' };
  }
  if (kind && typeof kind === 'object') {
    const o = kind as Line;
    const t = typeof o.type === 'string' ? o.type.toLowerCase() : '';
    const movePath = typeof o.move_path === 'string' && o.move_path ? o.move_path : typeof o.movePath === 'string' && o.movePath ? o.movePath : undefined;
    if (t === 'add' || t === 'create') return { op: 'create' };
    if (t === 'delete' || t === 'remove') return { op: 'delete' };
    if (movePath) return { op: 'move', to: movePath };
    return { op: 'edit' };
  }
  return { op: 'edit' };
}

function commandActionsDetail(raw: unknown, cwd?: string): ItemDetail | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const files: ItemFileRead[] = [];
  let cut = false;
  for (const a of raw as Line[]) {
    if (!a || typeof a !== 'object') continue;
    const t = typeof a.type === 'string' ? a.type : '';
    let entry: ItemFileRead | undefined;
    if (t === 'read' && typeof a.path === 'string' && a.path) {
      entry = { path: relPath(a.path, cwd), op: 'read' };
    } else if ((t === 'listFiles' || t === 'list_files') && typeof a.path === 'string' && a.path) {
      entry = { path: relPath(a.path, cwd), op: 'list' };
    } else if (t === 'search') {
      const p = typeof a.path === 'string' && a.path ? a.path : undefined;
      if (p) entry = { path: relPath(p, cwd), op: 'search' };
    }
    if (!entry) continue;
    if (files.length >= DETAIL_MAX_FILES) {
      cut = true;
      break;
    }
    files.push(entry);
  }
  return files.length > 0 ? { kind: 'read', files, ...(cut ? { cut: true } : {}) } : undefined;
}

interface CodexTurn {
  turnId: string;
  initiator: 'foreign' | 'harness';
  /** Interim commentary text since the last tool item (never accumulated across tool calls). */
  interim?: string;
  lastWords?: string;
  finalEmitted: boolean;
  /** `turn.started` is deferred until the first turn item (so `UserMessage` carries it for OV-4 receipt mapping). */
  startedEmitted: boolean;
  startTs: number;
  /** First user prompt text emitted on this turn (deduplicates rollouts that emit both `user_message` and `item_completed(UserMessage)`). */
  emittedUserText?: string;
  itemSeq: number;
  /** Cumulative per-turn file counts (`diff.updated`). */
  diff?: Map<string, { added: number; removed: number }>;
}

type ParsedCodexUser =
  | { kind: 'user' | 'wake' | 'summary' | 'none'; title: string; fullText?: string; summaryChars?: number; media: ItemMedia[]; images?: PromptImage[]; from?: ItemSender }
  | { kind: 'question_reply'; callId?: string; entries: CodexQuestionReplyEntry[]; media: ItemMedia[] };

function parseUserMessage(item: Line): ParsedCodexUser {
  const texts: string[] = [];
  const rawTexts: string[] = [];
  const media: ItemMedia[] = [];
  const images: PromptImage[] = [];
  if (typeof item.text === 'string') {
    const trimmed = item.text.trim();
    if (trimmed) rawTexts.push(trimmed);
    const cleaned = item.text.replace(BROWSER_CTX, '').replace(CODEX_STRIP_BLOCKS, '').trim();
    if (cleaned && !CODEX_NOISE_RE.test(cleaned)) texts.push(cleaned);
  }
  const content = Array.isArray(item.content) ? (item.content as Line[]) : [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string') {
      const trimmed = part.text.trim();
      if (trimmed) rawTexts.push(trimmed);
      const cleaned = part.text.replace(BROWSER_CTX, '').replace(CODEX_STRIP_BLOCKS, '').trim();
      if (cleaned && !CODEX_NOISE_RE.test(cleaned)) texts.push(cleaned);
    } else if (part.type === 'local_image' || part.type === 'input_image' || part.type === 'image') {
      const path = typeof part.path === 'string' && part.path ? part.path : typeof part.file_path === 'string' && part.file_path ? part.file_path : undefined;
      const mime = typeof part.mime_type === 'string' && part.mime_type ? part.mime_type : typeof part.media_type === 'string' && part.media_type ? part.media_type : undefined;
      media.push({ kind: 'image', source: 'user', ...(mime ? { mime } : {}), ...(path ? { path } : {}) });
      const url = typeof part.image_url === 'string' && part.image_url.startsWith('data:') ? part.image_url : undefined;
      images.push({ ...(mime ? { mime } : {}), ...(path ? { path } : {}), ...(url ? { data: url } : {}) });
    }
  }
  const plain = texts.join('\n').trim();
  const rawJoined = rawTexts.join('\n').trim();
  if (!media.length && !plain && rawJoined) return { kind: 'none', title: '', media };
  if (!media.length && plain) {
    const wrapped = parseCodexQuestionReply(plain);
    if (wrapped?.kind === 'question_reply') return { kind: 'question_reply', ...(wrapped.callId ? { callId: wrapped.callId } : {}), entries: wrapped.entries, media };
    if (wrapped?.kind === 'wrapper_other') return { kind: 'none', title: '', media };
  }
  if (!media.length && CODEX_SUMMARY_RE.test(plain)) {
    return { kind: 'summary', title: 'compaction summary', summaryChars: plain.length, media };
  }
  if (!media.length && CODEX_WAKE_RE.test(plain)) {
    return { kind: 'wake', title: plain.toLowerCase().startsWith('<subagent_notification') ? 'a message from another agent' : 'a background task finished', media };
  }
  // A message from another agent (agents-io's stamp or wake line, typed or sent into the thread): its words, and who.
  const peer = peerMessageOf(plain);
  const words = peer ? peer.body : plain;
  const imgTag = media.length ? `[${media.length} image${media.length > 1 ? 's' : ''}]` : '';
  const title = [oneLine(words, TITLE_MAX), imgTag].filter(Boolean).join(' ') || '(empty)';
  const fullText = words && words !== title ? (words.length > FULL_PROMPT_MAX ? words.slice(0, FULL_PROMPT_MAX) : words) : undefined;
  return { kind: 'user', title, ...(fullText ? { fullText } : {}), media, images, ...(peer ? { from: { kind: 'agent', ...(peer.name ? { name: peer.name } : {}) } as ItemSender } : {}) };
}

function extractAgentText(item: Line): string {
  if (typeof item.text === 'string' && item.text.trim()) return item.text;
  if (Array.isArray(item.content)) {
    return (item.content as Line[])
      .map((c) => (typeof c === 'string' ? c : typeof c?.text === 'string' ? c.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export class CodexTranscriptParser {
  private readonly finishedTurns = new Set<string>();
  readonly asyncQueue = new Map<string, PaneQuestion>();

  private restoring?: Map<string, QuestionCursor>;
  private completedQuestions: QuestionCursor[] = [];

  /** Seed before reading any lines. A reply or turn end can arrive before the first screen poll. */
  restoreQuestions(entries: QuestionCursor[] | undefined): void {
    if (entries?.length) this.restoring = new Map(entries.map(q => [q.fp, q]));
  }

  /** Restored ids are not proved against the transcript until its replay finishes. */
  get restoringQuestions(): boolean {
    return this.restoring !== undefined;
  }

  questionCursor(): QuestionCursor[] {
    const entries = [...(this.restoring?.values() ?? []), ...this.completedQuestions];
    for (const q of this.asyncQueue.values()) {
      if (q.requestId) entries.push({
        fp: q.fp, requestId: q.requestId,
        state: q.transcriptResolution ? 'transcript' : q.done ? 'screen' : 'pending',
      });
    }
    return entries;
  }

  /** A rewrite can remove a call or its reply. Neither can make a retired id answerable again. */
  finishQuestionReplay(): string[] | undefined {
    if (!this.restoring) return;
    const missing = [...this.restoring.values()].filter(q => q.state === 'pending').map(q => q.requestId);
    this.restoring = undefined;
    for (const q of this.asyncQueue.values()) if (q.transcriptResolution) q.done = true;
    return missing;
  }

  private addQuestions(callId: string, questions: unknown, stableId = true): void {
    for (const question of asyncQuestions(callId, questions)) {
      // id is the structured (tool, call id, question index). Bind the exact prompt and ordered
      // options too: a changed rollout must never inherit permission to answer the old request.
      const fp = createHash('sha256').update(JSON.stringify([
        this.o.fileKey, this.turnId, question.id, question.title, question.options,
      ])).digest('hex');
      const prior = this.asyncQueue.get(question.id);
      if (prior?.fp === fp) continue;
      if (prior?.requestId && !prior.done) this.emit({ t: 'request.resolved', requestId: prior.requestId, decision: null, by: 'runtime_cancelled' });
      // A parser-generated fallback item number alone cannot identify a call across rewrites.
      const restored = stableId && this.turnId ? this.restoring?.get(fp) : undefined;
      if (restored) this.restoring?.delete(fp);
      this.asyncQueue.set(question.id, {
        ...question, fp,
        ...(restored ? { requestId: restored.requestId, done: restored.state === 'screen', transcriptResolution: restored.state === 'transcript' } : {}),
      });
    }
  }
  private turn: CodexTurn | undefined;
  private model = '';
  /** The turn's commands run in a sandbox (`turn_context.sandbox_policy`): only then is an EPERM the sandbox's. */
  private sandboxed: boolean | undefined;
  /** The calls a block was told for (feature `notice.blocked`): an item and the model wire's output say it once. */
  private readonly told = new Set<string>();
  /** The model wire's calls by call id: what a rejected one was (`response_item`). */
  private readonly calls = new Map<string, string>();
  /** Active compaction boundary being assembled across `compacted`, `context_compacted`, and `ContextCompaction` in any order. */
  private activeCompaction:
    | {
        compactionId: string;
        preTokens?: number;
        summary?: string;
        summaryTruncated?: true;
        summaryChars?: number;
        durationMs?: number;
      }
    | undefined;
  private results = 0;
  private out: HarnessEvent[] = [];
  private ts = 0;
  private seq = 0;
  /** Question metadata cached passively from `response_item` `request_user_input*` calls, keyed by `call_id`. */
  private readonly pendingQuestions = new Map<string, Array<{ header?: string; options?: Array<{ label: string; description?: string }> }>>();
  /** Request ids already emitted for `<send_user_message_question_reply>` (dedups `user_message` + `item_completed`). */
  private readonly emittedReplies = new Set<string>();

  constructor(private readonly o: CodexParserOptions) {}

  get turnOpen(): boolean {
    return this.turn !== undefined;
  }

  /** True while `task_started` opened a turn whose `turn.started` is deferred until its first item. */
  get turnStartPending(): boolean {
    return this.turn !== undefined && !this.turn.startedEmitted;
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

  /** Cross-turn state before where reading starts (a reopen). */
  prime(value: unknown): void {
    const v = value as Line | null;
    if (!v || typeof v !== 'object') return;
    if (v.type === 'turn_context' && typeof v.payload?.model === 'string' && v.payload.model) this.model = v.payload.model;
    else if (v.type === 'thread_settings_applied' && typeof v.payload?.model === 'string' && v.payload.model) this.model = v.payload.model;
    else if (v.type === 'event_msg' && v.payload?.type === 'thread_settings_applied') {
      const m = v.payload?.thread_settings?.model ?? v.payload?.model;
      if (typeof m === 'string' && m) this.model = m;
    }
  }

  /** No separate pre-opening plan scan needed for Codex rollouts yet. */
  plan(_value: unknown): HarnessEvent[] {
    return [];
  }

  /** Codex rollouts end turns explicitly via `task_complete` / `turn_aborted`. */
  idle(): HarnessEvent[] {
    return [];
  }

  end(why: 'process_exited' | 'conversation_cleared'): HarnessEvent[] {
    this.out = [];
    this.ts = (this.o.now ?? Date.now)();
    if (why === 'process_exited') this.complete('ambiguous', { code: 'process_exited', retryable: false, message: 'the terminal agent exited' });
    else this.complete('interrupted', { code: 'conversation_cleared', retryable: false, message: 'the conversation was cleared in the terminal' });
    return this.out;
  }

  line(value: unknown): HarnessEvent[] {
    this.completedQuestions = [];
    this.out = [];
    const v = value as Line | null;
    if (!v || typeof v !== 'object') return this.out;
    const ts = typeof v.timestamp === 'string' ? Date.parse(v.timestamp) : NaN;
    this.ts = Number.isFinite(ts) ? ts : (this.o.now ?? Date.now)();
    const ord = typeof v.ordinal === 'number' ? String(v.ordinal) : String(++this.seq);

    switch (v.type) {
      case 'turn_context':
      case 'thread_settings_applied': {
        if (typeof v.payload?.model === 'string' && v.payload.model) this.model = v.payload.model;
        const sb = v.payload?.sandbox_policy;
        const sandboxed = codexSandboxed(typeof sb === 'string' ? sb : sb?.type ?? sb?.mode ?? v.payload?.sandbox_mode);
        if (sandboxed !== undefined) this.sandboxed = sandboxed;
        break;
      }
      case 'compacted':
        this.onCompactedLine(v.payload as Line | undefined, ord);
        break;
      case 'response_item':
        this.cacheResponseQuestion(v.payload as Line | undefined);
        this.responseCall(v.payload as Line | undefined);
        break;
      case 'event_msg':
        this.onEventMsg(v.payload as Line | undefined, ord);
        break;
      default:
        break;
    }
    return this.out;
  }

  private onEventMsg(p: Line | undefined, ord: string): void {
    if (!p || typeof p !== 'object') return;
    if ((p.type === 'task_complete' || p.type === 'turn_aborted') && p.turn_id && this.finishedTurns.has(`o:${p.turn_id}`)) return;
    switch (p.type) {
      case 'task_started': {
        if (p.turn_id && (this.turn?.turnId === `o:${p.turn_id}` || this.finishedTurns.has(`o:${p.turn_id}`))) return;
        if (this.turn) this.complete('completed');
        const rawTurn = typeof p.turn_id === 'string' && p.turn_id ? p.turn_id : `${this.o.fileKey}:${ord}`;
        const trigger = p.turn_attribution?.turn_trigger;
        // Desktop uses "composer" for human input. Background and system turns stay quiet.
        const initiator: 'foreign' | 'harness' = trigger === undefined || trigger === null || trigger === 'user' || trigger === 'composer' ? 'foreign' : 'harness';
        const turnId = `o:${rawTurn}`;
        // Defer emitting `turn.started` until the first turn item (typically `UserMessage`) so `PaneInput.lineEvents`
        // sees `turn.started` alongside the prompt receipt on the same line.
        this.turn = { turnId, initiator, finalEmitted: false, startedEmitted: false, startTs: this.ts, itemSeq: 0 };
        return;
      }
      case 'thread_settings_applied': {
        const m = p.thread_settings?.model ?? p.model;
        if (typeof m === 'string' && m) this.model = m;
        return;
      }
      case 'user_message': {
        const text =
          typeof p.message === 'string' && p.message.trim()
            ? p.message
            : typeof p.text === 'string' && p.text.trim()
              ? p.text
              : '';
        // Its images as Codex writes them beside the words: `images` (data URLs) and `local_images` (paths on this machine).
        const pics: Line[] = [
          ...(Array.isArray(p.images) ? (p.images as unknown[]).filter((u): u is string => typeof u === 'string' && u.length > 0).map((u) => ({ type: 'input_image', image_url: u })) : []),
          ...(Array.isArray(p.local_images) ? (p.local_images as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0).map((path) => ({ type: 'local_image', path })) : []),
        ];
        const synthetic: Line = text ? { content: [{ type: 'text', text }, ...pics] } : Array.isArray(p.content) ? { content: p.content } : { content: pics };
        this.onItemCompleted({ type: 'UserMessage', id: typeof p.id === 'string' ? p.id : undefined, ...synthetic }, ord, typeof p.turn_id === 'string' ? p.turn_id : undefined);
        return;
      }
      case 'item_completed':
        this.onItemCompleted(p.item as Line | undefined, ord, typeof p.turn_id === 'string' ? p.turn_id : undefined, p);
        return;
      case 'context_compacted':
        this.onCompactionItem(undefined, ord, p);
        return;
      case 'task_complete': {
        this.activeCompaction = undefined;
        if (!this.turn) return;
        const lastMsg = typeof p.last_agent_message === 'string' && p.last_agent_message.trim() ? p.last_agent_message : undefined;
        if (lastMsg && !this.turn.finalEmitted) {
          this.turn.lastWords = lastMsg;
          this.emit({ t: 'text.snapshot', text: lastMsg, final: true });
          this.turn.finalEmitted = true;
        }
        const err = p.error;
        const durationMs = typeof p.duration_ms === 'number' ? p.duration_ms : undefined;
        if (err) {
          const msg = typeof err === 'string' ? err : typeof err.message === 'string' ? err.message : 'turn failed';
          const info = err.codex_error_info ?? err.codexErrorInfo;
          const code = typeof err.code === 'string' ? err.code : typeof info === 'string' ? info : info && typeof info === 'object' ? (Object.keys(info)[0] ?? 'turn_error') : 'turn_error';
          // The model's provider refused (Codex's policy errors): feature `notice.blocked`.
          if (CODEX_POLICY_ERRORS.has(code)) this.emit(blockedNotice({ by: 'policy', what: 'reply', kind: code, reason: msg, stopped: true }));
          this.complete('failed', { code, retryable: false, message: oneLine(msg, 300) }, durationMs);
        } else {
          this.complete('completed', undefined, durationMs);
        }
        return;
      }
      case 'turn_aborted': {
        this.activeCompaction = undefined;
        if (!this.turn) return;
        this.complete('interrupted');
        return;
      }
      case 'token_count': {
        // Do not flush a deferred `task_started` on pre-turn `token_count` accounting lines, or `UserMessage`
        // on the next line would lose `turn.started` for OV-4 host receipt mapping.
        if (this.turn && !this.turn.startedEmitted) return;
        const last = p.info?.last_token_usage;
        const total = p.info?.total_token_usage;
        const numsOf = (raw: unknown): Record<string, number> => {
          const out: Record<string, number> = {};
          if (raw && typeof raw === 'object') {
            for (const [k, n] of Object.entries(raw as Record<string, unknown>)) if (typeof n === 'number' && Number.isFinite(n)) out[k] = n;
          }
          return out;
        };
        const lastNums = numsOf(last);
        const totalNums = numsOf(total);
        // Keep incremental per-request usage (`last_token_usage`) distinct from session-cumulative snapshots (`total_token_usage`).
        const usage: Record<string, unknown> = Object.keys(lastNums).length ? lastNums : Object.keys(totalNums).length ? { total: totalNums } : {};
        // Single-call context occupancy comes ONLY from `last_token_usage` (never session-cumulative `total_token_usage`).
        let context: { used: number; limit?: number; limitSource?: 'harness'; updatedAt: number } | undefined;
        if (last && typeof last === 'object') {
          const l = last as Record<string, unknown>;
          const usedRaw =
            typeof l.input_tokens === 'number' && Number.isFinite(l.input_tokens) && l.input_tokens >= 0
              ? l.input_tokens
              : typeof l.total_tokens === 'number' && Number.isFinite(l.total_tokens) && l.total_tokens >= 0
                ? l.total_tokens
                : undefined;
          const win = p.info?.model_context_window;
          const limit = typeof win === 'number' && Number.isFinite(win) && win >= 1 ? Math.round(win) : undefined;
          if (usedRaw !== undefined) context = { used: Math.round(usedRaw), ...(limit !== undefined ? { limit, limitSource: 'harness' } : {}), updatedAt: this.ts };
        }
        if (Object.keys(usage).length || context) this.emit({ t: 'usage', usage, ...(context ? { context } : {}) });
        return;
      }
      default:
        return;
    }
  }

  private flushStart(): void {
    const t = this.turn;
    if (!t || t.startedEmitted) return;
    t.startedEmitted = true;
    this.out.push({
      ts: t.startTs,
      turnId: t.turnId,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'turn.started', turnId: t.turnId, inputIds: [], replyRoute: null, initiator: t.initiator },
    });
  }

  /** A prompt's images (HX-13): in the host's store as `content` blocks where `putBlob` takes them, else references (`media`). */
  private promptMedia(media: ItemMedia[], images: PromptImage[] | undefined): { media?: ItemMedia[]; content?: ContentBlock[] } {
    if (!media.length) return {};
    if (!this.o.putBlob || !images?.length) return { media };
    const p = promptImages(images, this.o.putBlob);
    return { ...(p.content.length ? { content: p.content } : {}), ...(p.media.length ? { media: p.media } : {}) };
  }

  private ensureTurn(ord: string, initiator: 'foreign' | 'harness', rawTurnId?: string): CodexTurn {
    if (!this.turn) {
      const turnId = `o:${rawTurnId && rawTurnId.length > 0 ? rawTurnId : `${this.o.fileKey}:${ord}`}`;
      this.turn = { turnId, initiator, finalEmitted: false, startedEmitted: false, startTs: this.ts, itemSeq: 0 };
    }
    this.flushStart();
    return this.turn;
  }

  private onItemCompleted(item: Line | undefined, ord: string, rawTurnId?: string, envelope?: Line): void {
    if (!item || typeof item !== 'object' || typeof item.type !== 'string') return;
    const maxPreview = this.o.previewChars ?? 400;
    const nextSeq = this.turn ? ++this.turn.itemSeq : ++this.seq;
    const itemId = typeof item.id === 'string' && item.id ? item.id : `cx:${this.o.fileKey}:${ord}:${nextSeq}`;

    switch (item.type) {
      case 'UserMessage': {
        if (rawTurnId && (this.finishedTurns.has(`o:${rawTurnId}`) || (this.turn && this.turn.turnId !== `o:${rawTurnId}`))) return;
        const u = parseUserMessage(item);
        if (u.kind === 'none') return;
        if (u.kind === 'question_reply') {
          this.activeCompaction = undefined;
          const remaining = u.entries.filter(entry => {
            const id = JSON.stringify(['request_user_input_async', entry.callId, entry.index]);
            if (this.emittedReplies.has(id)) return false;
            const question = this.asyncQueue.get(id);
            if (!question) return true;
            if (question.requestId) this.rememberReply(id);
            if (!question.done) question.transcriptResolution = true;
            if (question.requestId && !question.done) this.emit({
              t: 'request.resolved', requestId: question.requestId, decision: { kind: 'answer', answers: { answer: entry.answer } },
              by: { kind: 'human', where: 'terminal' },
            });
            question.done = true;
            return !question.requestId;
          });
          if (!remaining.length) return;
          const turn = this.ensureTurn(ord, 'foreign', rawTurnId);
          u.entries = remaining;
          const requestId = u.callId ? `q:${this.o.fileKey}:${u.callId}${u.entries[0]?.index ? `:${u.entries[0].index}` : ''}` : `q:${this.o.fileKey}:${itemId}`;
          const contentSig = `sig:${turn.turnId}:${JSON.stringify(u.entries.map((e) => [e.question, e.answer, e.callId ?? null, e.index ?? null]))}`;
          if (this.emittedReplies.has(requestId) || this.emittedReplies.has(contentSig)) return;
          this.rememberReply(requestId);
          this.rememberReply(contentSig);
          this.results += 1;
          const cached = u.callId ? this.pendingQuestions.get(u.callId) : undefined;
          const questions: RequestQuestion[] = [];
          const answers: Record<string, string | string[]> = {};
          const usedIds = new Set<string>();
          u.entries.forEach((entry, i) => {
            const baseIdx = entry.index ?? i;
            let qid = `q${baseIdx}`;
            if (usedIds.has(qid)) {
              let next = i;
              while (usedIds.has(`q${next}`)) next++;
              qid = `q${next}`;
            }
            usedIds.add(qid);
            const meta = cached?.[baseIdx] ?? cached?.[i];
            questions.push({
              id: qid,
              text: entry.question,
              ...(meta?.header ? { header: meta.header } : {}),
              ...(meta?.options?.length ? { options: meta.options } : {}),
            });
            answers[qid] = entry.answer;
          });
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
          return;
        }
        if (u.kind === 'summary') {
          const msg = u.summaryChars && u.summaryChars > 0 ? `compaction summary (${u.summaryChars} chars)` : 'compaction summary';
          this.emitDetailNotice(msg, `summary:${itemId}`);
          return;
        }
        this.activeCompaction = undefined;
        const userSig = u.fullText ?? u.title;
        if (this.turn?.emittedUserText !== undefined && this.turn.emittedUserText === userSig) return;
        const turn = this.ensureTurn(ord, u.kind === 'wake' ? 'harness' : 'foreign', rawTurnId);
        turn.emittedUserText = userSig;
        // A message from another agent is shown as the message it is, whatever started its turn.
        if (u.kind === 'wake' || (turn.initiator === 'harness' && !u.from)) {
          this.out.push({
            ts: this.ts,
            turnId: turn.turnId,
            level: 'detail',
            audience: 'status',
            durability: 'durable',
            body: { t: 'notice', code: 'other', message: u.title || 'a system prompt' },
          });
          return;
        }
        const id = `user:${itemId}`;
        this.emit(
          {
            t: 'item.completed',
            item: {
              itemId: id,
              type: 'user_message',
              title: u.title,
              status: 'completed',
              ...(u.fullText ? { inputSummary: u.fullText } : {}),
              ...this.promptMedia(u.media, u.images),
              ...(u.from ? { from: u.from } : {}),
            },
          },
          id,
        );
        return;
      }
      case 'AgentMessage': {
        this.activeCompaction = undefined;
        const turn = this.ensureTurn(ord, 'harness', rawTurnId);
        if (item.questions?.length) {
          this.addQuestions(itemId, item.questions, typeof item.id === 'string' && !!item.id.trim());
          return;
        }
        const text = extractAgentText(item);
        if (!text) return;
        const isFinal = item.phase === 'final_answer';
        if (isFinal) {
          turn.interim = undefined;
          turn.lastWords = text;
          this.emit({ t: 'text.snapshot', text, final: true });
          turn.finalEmitted = true;
        } else {
          turn.interim = turn.interim ? `${turn.interim}\n\n${text}` : text;
          turn.lastWords = turn.interim;
          this.emit({ t: 'text.snapshot', text: turn.interim, final: false });
        }
        return;
      }
      case 'Reasoning': {
        this.ensureTurn(ord, 'harness', rawTurnId);
        const parts = Array.isArray(item.summary_text) ? (item.summary_text as unknown[]).filter((s): s is string => typeof s === 'string') : [];
        const said = parts.join('\n\n') || (typeof item.text === 'string' ? item.text : '');
        const shown = said.trim() ? clipPreview(said.trim(), 1200) : undefined;
        const summary: ItemSummary = {
          itemId,
          type: 'reasoning',
          title: oneLine(said, 120) || 'thinking',
          status: 'completed',
          ...(shown ? { result: { preview: shown.preview, truncated: shown.truncated, isError: false } } : {}),
          ...(shown?.truncated ? { full: { text: Buffer.byteLength(said.trim(), 'utf8') } } : {}),
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        return;
      }
      case 'CommandExecution': {
        this.ensureTurn(ord, 'harness', rawTurnId).interim = undefined;
        this.results += 1;
        const rawCmd = typeof item.command === 'string' ? item.command : Array.isArray(item.command) ? item.command.join(' ') : '';
        const cmd = stripShellWrapper(rawCmd);
        const inputSummary = oneLine(cmd, 120);
        const cutInput = inputSummary !== cmd;
        const execution = codexExecution(item);
        const exitCode = execution?.exitCode;
        const isDeclined = item.status === 'declined';
        const isError = !isDeclined && (item.status === 'failed' || (exitCode !== undefined && exitCode !== 0));
        const out = typeof item.aggregated_output === 'string' ? item.aggregated_output : typeof item.formatted_output === 'string' ? item.formatted_output : '';
        const p = clipPreview(out, maxPreview);
        const detail = commandActionsDetail(item.command_actions ?? item.commandActions, this.o.cwd);
        const summary: ItemSummary = {
          itemId,
          type: 'command',
          ...(execution ? { execution } : {}),
          title: cmd ? `Bash: ${oneLine(cmd, 80)}` : 'Bash',
          status: isDeclined ? 'declined' : isError ? 'failed' : 'completed',
          ...(cmd ? { inputSummary } : {}),
          result: { preview: p.preview, truncated: p.truncated, isError },
          ...(detail ? { detail } : {}),
          ...(p.truncated || cutInput
            ? { full: { ...(p.truncated ? { result: Buffer.byteLength(out, 'utf8') } : {}), ...(cutInput ? { input: Buffer.byteLength(rawCmd, 'utf8') } : {}) } }
            : {}),
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        if (isError) this.block(codexOutputBlock(out, { sandboxed: this.sandboxed === true }), itemId, summary.title);
        return;
      }
      case 'FileChange': {
        const turn = this.ensureTurn(ord, 'harness', rawTurnId);
        turn.interim = undefined;
        this.results += 1;
        const changesArray = Array.isArray(item.changes) ? (item.changes as Line[]) : [];
        const changesMap =
          !Array.isArray(item.changes) && item.changes && typeof item.changes === 'object'
            ? Object.entries(item.changes as Record<string, unknown>)
            : [];
        const rawPatch = typeof item.patch === 'string' ? item.patch : typeof item.diff === 'string' ? item.diff : '';
        const allFiles: ItemFileChange[] = [];
        const previewDiffs: string[] = [];
        const isFailed = item.status === 'failed';
        const isDeclined = item.status === 'declined';
        const notApplied = isFailed || isDeclined;
        const pushChange = (cPath: string, c: Line) => {
          const cDiff =
            typeof c.unified_diff === 'string' && c.unified_diff.trim()
              ? c.unified_diff
              : typeof c.diff === 'string' && c.diff.trim()
                ? c.diff
                : typeof c.patch === 'string' && c.patch.trim()
                  ? c.patch
                  : '';
          if (cDiff) previewDiffs.push(cDiff);
          if (!cPath && cDiff) {
            for (const parsed of parseCodexPatch(cDiff, this.o.cwd)) {
              allFiles.push(notApplied ? { path: parsed.path, op: parsed.op, ...(parsed.to ? { to: parsed.to } : {}) } : parsed);
            }
            return;
          }
          if (!cPath) return;
          const { op, to } = fileOpOfKind(c.kind ?? c);
          const counts = notApplied
            ? undefined
            : countDiffLines(cDiff) ??
              (typeof c.content === 'string' && (op === 'create' || op === 'delete')
                ? op === 'create'
                  ? { added: countTextLines(c.content), removed: 0 }
                  : { added: 0, removed: countTextLines(c.content) }
                : undefined);
          allFiles.push({
            path: relPath(cPath, this.o.cwd),
            op,
            ...(to ? { to: relPath(to, this.o.cwd) } : {}),
            ...(counts ? { added: counts.added, removed: counts.removed } : {}),
          });
        };
        if (changesArray.length > 0) {
          for (const c of changesArray) {
            if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
            pushChange(typeof c.path === 'string' ? c.path : '', c);
          }
        } else if (changesMap.length > 0) {
          for (const [keyPath, raw] of changesMap) {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
            const c = raw as Line;
            const cPath = typeof c.path === 'string' && c.path ? c.path : keyPath;
            pushChange(cPath, c);
          }
        } else if (rawPatch) {
          for (const entry of parseCodexPatch(rawPatch, this.o.cwd)) {
            allFiles.push(notApplied ? { path: entry.path, op: entry.op, ...(entry.to ? { to: entry.to } : {}) } : entry);
          }
        } else if (typeof item.path === 'string' && item.path) {
          const { op, to } = fileOpOfKind(item.kind ?? item);
          allFiles.push({ path: relPath(item.path, this.o.cwd), op, ...(to ? { to: relPath(to, this.o.cwd) } : {}) });
        }
        const cut = allFiles.length > DETAIL_MAX_FILES;
        const detailFiles = allFiles.slice(0, DETAIL_MAX_FILES);
        const paths = changesArray.map((c) => (typeof c?.path === 'string' ? c.path : '')).filter(Boolean);
        const allPaths = paths.length ? paths : allFiles.map((f) => f.path ?? '').filter(Boolean);
        // Patch-only and map-keyed rollout items must not embed raw file paths in `title`, which survives card-tier projection (SI-4).
        const label = paths.length
          ? oneLine(paths.join(', '), 80)
          : changesMap.length === 0 && !rawPatch && typeof item.path === 'string' && item.path
            ? oneLine(item.path, 80)
            : allFiles.length
              ? `${allFiles.length} file${allFiles.length === 1 ? '' : 's'}`
              : 'files';
        const diff = previewDiffs.join('\n') || rawPatch;
        const p = clipPreview(diff || `${changesArray.length || changesMap.length || allFiles.length || 1} file change(s)`, maxPreview);
        const summary: ItemSummary = {
          itemId,
          type: 'file_change',
          title: `Edit: ${label}`,
          status: isDeclined ? 'declined' : isFailed ? 'failed' : 'completed',
          ...(allPaths.length ? { inputSummary: oneLine(allPaths.join(', '), 120) } : {}),
          result: { preview: p.preview, truncated: p.truncated, isError: isFailed },
          ...(detailFiles.length ? { detail: { kind: 'file', files: detailFiles, ...(cut ? { cut: true } : {}) } } : {}),
          ...(p.truncated && diff ? { full: { result: Buffer.byteLength(diff, 'utf8') } } : {}),
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        if (!notApplied) {
          const counted = allFiles.filter((f) => (f.op === 'move' && f.to ? f.to : f.path) && (f.added !== undefined || f.removed !== undefined));
          if (counted.length > 0) {
            const turnDiff = (turn.diff ??= new Map<string, { added: number; removed: number }>());
            let moved = false;
            for (const f of counted) {
              // Use canonical destination path on renames to match SessionIndex and avoid double-counting under old & new paths.
              const fp = f.op === 'move' && f.to ? f.to : f.path!;
              const added = f.added ?? 0;
              const removed = f.removed ?? 0;
              const was = turnDiff.get(fp);
              turnDiff.set(fp, { added: (was?.added ?? 0) + added, removed: (was?.removed ?? 0) + removed });
              if (!was || added || removed) moved = true;
            }
            if (moved) this.emit({ t: 'diff.updated', files: [...turnDiff].slice(0, 500).map(([fp, c]) => ({ path: fp, ...c })) });
          }
        }
        return;
      }
      case 'McpToolCall': {
        this.ensureTurn(ord, 'harness', rawTurnId).interim = undefined;
        this.results += 1;
        const server = typeof item.server === 'string' ? item.server : typeof item.serverName === 'string' ? item.serverName : 'mcp';
        const name = typeof item.tool === 'string' ? item.tool : typeof item.toolName === 'string' ? item.toolName : 'tool';
        const isError = item.status === 'failed' || item.isError === true;
        const rawOut = typeof item.result === 'string' ? item.result : item.result !== undefined ? JSON.stringify(item.result) : typeof item.error === 'string' ? item.error : '';
        const p = clipPreview(rawOut, maxPreview);
        const summary: ItemSummary = {
          itemId,
          type: 'mcp_tool',
          title: `${server}.${name}`,
          status: isError ? 'failed' : 'completed',
          tool: { server, name },
          result: { preview: p.preview, truncated: p.truncated, isError },
          ...(p.truncated ? { full: { result: Buffer.byteLength(rawOut, 'utf8') } } : {}),
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        if (isError) {
          const said = Array.isArray(item.result?.content) ? (item.result.content as Line[]).filter((c) => typeof c?.text === 'string').map((c) => c.text as string).join('\n') : rawOut;
          this.block(codexOutputBlock(said), itemId, summary.title);
        }
        return;
      }
      case 'ImageView': {
        this.ensureTurn(ord, 'harness', rawTurnId).interim = undefined;
        this.results += 1;
        const path = typeof item.path === 'string' ? item.path : typeof item.file_path === 'string' ? item.file_path : undefined;
        const summary: ItemSummary = {
          itemId,
          type: 'tool',
          title: path ? `Read: ${oneLine(path, 80)}` : 'Read image',
          status: 'completed',
          ...(path ? { inputSummary: oneLine(path, 120), media: [{ kind: 'image', path, source: 'read' }], detail: { kind: 'read', files: [{ path: relPath(path, this.o.cwd), op: 'read' }] } } : {}),
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        return;
      }
      case 'SubAgentActivity':
      case 'CollabAgentToolCall': {
        this.ensureTurn(ord, 'harness', rawTurnId).interim = undefined;
        this.results += 1;
        const isError = item.status === 'failed';
        const path = item.agent_path ?? item.agentPath;
        const agentPath = typeof path === 'string' ? path : '';
        const tool = typeof item.tool === 'string' ? item.tool : '';
        const prompt = typeof item.prompt === 'string' ? item.prompt : '';
        const shortName = agentPath ? agentPath.split('/').pop()! : tool || 'subagent';
        const ev = typeof item.event === 'string' ? item.event : typeof item.kind === 'string' ? item.kind : prompt || tool || 'activity';
        const title = tool && prompt && !agentPath ? `${oneLine(tool, 40)}: ${oneLine(prompt, 80)}` : `subagent(${oneLine(shortName, 40)}): ${oneLine(ev, 80)}`;
        const resultText = typeof item.result === 'string' ? item.result : typeof item.error === 'string' ? item.error : '';
        const p = resultText ? clipPreview(resultText, maxPreview) : undefined;
        // The thread it spawned or acts on: a spawned agent's own rollout is read for its steps (observe/subagents.ts).
        const receivers = item.receiver_thread_ids ?? item.receiverThreadIds;
        const id = item.agent_thread_id ?? item.agentThreadId ?? item.new_thread_id ?? (Array.isArray(receivers) ? receivers[0] : undefined);
        const agentId = typeof id === 'string' && id.length <= 256 ? id : undefined;
        const updates = codexAgentUpdates(item);
        const states = item.agents_states ?? item.agentsStates;
        const st = agentId ? states?.[agentId]?.status : undefined;
        const run = isError || st === 'errored' || st === 'not_found' ? 'failed' : st === 'completed' || st === 'shutdown' ? 'completed' : 'running';
        const summary: ItemSummary = {
          itemId,
          type: 'subagent',
          title,
          status: isError ? 'failed' : 'completed',
          ...(typeof item.agent_thread_id === 'string' ? { inputSummary: item.agent_thread_id } : prompt ? { inputSummary: oneLine(prompt, 120) } : {}),
          ...(p ? { result: { preview: p.preview, truncated: p.truncated, isError } } : {}),
          ...(!updates
            ? {
                detail: {
                  kind: 'subagent',
                  agentType: agentPath ? shortName : 'spawned agent',
                  ...(agentId ? { agentId } : {}),
                  ...(prompt ? { description: oneLine(prompt, 200), prompt: prompt.length > 4000 ? { text: prompt.slice(0, 4000), cut: true, bytes: Buffer.byteLength(prompt, 'utf8') } : { text: prompt } } : {}),
                  ...(typeof item.model === 'string' && item.model ? { model: item.model } : {}),
                  background: true,
                  run,
                } as ItemDetail,
              }
            : { detail: updates }),
          ...(p?.truncated ? { full: { result: Buffer.byteLength(resultText, 'utf8') } } : {}),
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        return;
      }
      case 'Extension': {
        this.ensureTurn(ord, 'harness', rawTurnId).interim = undefined;
        this.results += 1;
        const name = typeof item.name === 'string' ? item.name : typeof item.extension === 'string' ? item.extension : 'extension';
        const isWeb = name === 'web.search' || name === 'web_search';
        const query = typeof item.query === 'string' ? item.query : typeof item.input?.query === 'string' ? item.input.query : typeof item.action?.url === 'string' ? item.action.url : undefined;
        const isError = item.status === 'failed';
        const summary: ItemSummary = {
          itemId,
          type: isWeb ? 'web_search' : 'tool',
          title: query ? `${name}: ${oneLine(query, 80)}` : name,
          status: isError ? 'failed' : 'completed',
          ...(query ? { inputSummary: oneLine(query, 120) } : {}),
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        return;
      }
      case 'ContextCompaction': {
        this.onCompactionItem(item, ord, envelope);
        return;
      }
      default:
        return;
    }
  }

  /** A block Codex's side made (feature `notice.blocked`), once per call. */
  private block(b: ReturnType<typeof codexOutputBlock>, itemId: string, title: string): void {
    if (!b || !this.turn || this.told.has(itemId)) return;
    this.told.add(itemId);
    if (this.told.size > 256) this.told.delete(this.told.values().next().value!);
    this.emit(blockedNotice({ ...b, what: 'tool', itemId, title }), itemId);
  }

  /**
   * The model wire's calls and outputs (`response_item`), for what no `item_completed` says: a command Codex's auto
   * review or exec policy rejected before it ran (`exec_command failed …: CreateProcess { message: "Rejected(…)" }`)
   * has no `CommandExecution` item. The call names the command.
   */
  private responseCall(payload: Line | undefined): void {
    if (!payload || typeof payload !== 'object') return;
    const callId = typeof payload.call_id === 'string' && payload.call_id ? payload.call_id : undefined;
    if (!callId) return;
    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      let cmd: string | undefined;
      if (typeof payload.arguments === 'string') {
        try {
          const a = JSON.parse(payload.arguments) as Line;
          cmd = typeof a?.cmd === 'string' ? a.cmd : typeof a?.command === 'string' ? a.command : Array.isArray(a?.command) ? (a.command as unknown[]).join(' ') : undefined;
        } catch {}
      }
      const name = typeof payload.name === 'string' ? payload.name : 'tool';
      this.calls.set(callId, cmd ? `Bash: ${oneLine(stripShellWrapper(cmd), 80)}` : name);
      if (this.calls.size > 256) this.calls.delete(this.calls.keys().next().value!);
      return;
    }
    if (payload.type !== 'function_call_output' && payload.type !== 'custom_tool_call_output') return;
    const out = typeof payload.output === 'string' ? payload.output : Array.isArray(payload.output) ? (payload.output as Line[]).map((o) => (typeof o?.text === 'string' ? o.text : '')).join('\n') : '';
    if (!/Rejected\(/.test(out)) return;
    const named = /exec_command failed for `([^`]+)`/.exec(out)?.[1];
    const title = named ? `Bash: ${oneLine(stripShellWrapper(named), 80)}` : (this.calls.get(callId) ?? 'exec');
    this.block(codexOutputBlock(out), callId, title);
  }

  private rememberReply(id: string): void {
    this.emittedReplies.add(id);
    if (this.emittedReplies.size > 400) this.emittedReplies.delete(this.emittedReplies.values().next().value!);
  }

  private cacheResponseQuestion(payload: Line | undefined): void {
    if (!payload || typeof payload !== 'object' || payload.type !== 'function_call') return;
    const name = typeof payload.name === 'string' ? payload.name.replace(/^message_user\./, '') : '';
    if (name !== 'request_user_input' && name !== 'request_user_input_async') return;
    const callId = typeof payload.call_id === 'string' && payload.call_id.trim() ? payload.call_id.trim() : undefined;
    if (!callId) return;
    let args: Record<string, unknown> | undefined;
    if (typeof payload.arguments === 'string') {
      try {
        const parsed = JSON.parse(payload.arguments) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
      } catch {}
    } else if (payload.arguments && typeof payload.arguments === 'object' && !Array.isArray(payload.arguments)) {
      args = payload.arguments as Record<string, unknown>;
    }
    const rawQs = Array.isArray(args?.questions) ? (args!.questions as Line[]) : [];
    if (name === 'request_user_input_async') this.addQuestions(callId, rawQs);
    if (!rawQs.length) return;
    const metas = rawQs.map((q) => {
      const header = typeof q?.header === 'string' && q.header.trim() ? q.header.trim().slice(0, 200) : undefined;
      const options: Array<{ label: string; description?: string }> = [];
      if (Array.isArray(q?.options)) {
        for (const opt of q.options as unknown[]) {
          if (typeof opt === 'string' && opt.trim()) {
            options.push({ label: opt.trim() });
          } else if (opt && typeof opt === 'object') {
            const o = opt as Record<string, unknown>;
            const label = typeof o.label === 'string' && o.label.trim() ? o.label.trim() : typeof o.title === 'string' && o.title.trim() ? o.title.trim() : '';
            const desc = typeof o.description === 'string' && o.description.trim() ? o.description.trim() : undefined;
            if (label) options.push({ label, ...(desc ? { description: desc } : {}) });
          }
        }
      }
      return { ...(header ? { header } : {}), ...(options.length ? { options } : {}) };
    });
    this.pendingQuestions.set(callId, metas);
    if (this.pendingQuestions.size > 100) {
      const oldest = this.pendingQuestions.keys().next().value;
      if (oldest !== undefined) this.pendingQuestions.delete(oldest);
    }
  }

  private onCompactedLine(payload: Line | undefined, ord: string): void {
    const rawMsg = typeof payload?.message === 'string' ? payload.message : undefined;
    const clipped = clipCompactionSummary(rawMsg);
    const usage = payload?.latest_token_usage_record?.usage as Line | undefined;
    const rawTok = usage?.input_tokens ?? usage?.total_tokens;
    const preTokens = typeof rawTok === 'number' && Number.isFinite(rawTok) && rawTok >= 0 ? Math.floor(rawTok) : undefined;
    const compId =
      typeof payload?.compaction_response_id === 'string' && payload.compaction_response_id
        ? `compaction:${payload.compaction_response_id}`
        : `compaction:${this.o.fileKey}:${ord}`;
    const cur = this.activeCompaction;
    if (cur) {
      let changed = false;
      if (preTokens !== undefined && cur.preTokens === undefined) {
        cur.preTokens = preTokens;
        changed = true;
      }
      if (clipped !== undefined && cur.summary === undefined) {
        cur.summary = clipped.summary;
        cur.summaryChars = clipped.summaryChars;
        if (clipped.summaryTruncated) cur.summaryTruncated = true;
        changed = true;
      }
      if (changed) {
        this.emit({
          t: 'session.compacted',
          scope: 'context',
          status: 'completed',
          compactionId: cur.compactionId,
          ...(cur.preTokens !== undefined ? { preTokens: cur.preTokens } : {}),
          ...(cur.summary !== undefined ? { summary: cur.summary } : {}),
          ...(cur.summaryTruncated ? { summaryTruncated: true } : {}),
          ...(cur.summaryChars !== undefined ? { summaryChars: cur.summaryChars } : {}),
          ...(cur.durationMs !== undefined ? { durationMs: cur.durationMs } : {}),
        });
      }
    } else {
      this.activeCompaction = {
        compactionId: compId,
        ...(preTokens !== undefined ? { preTokens } : {}),
        ...(clipped ?? {}),
      };
      this.emitCompaction(compId, this.activeCompaction);
    }
    if (clipped) {
      this.emitDetailNotice(`compaction summary (${clipped.summaryChars} chars)`, `summary:${this.o.fileKey}:${ord}`);
    }
  }

  private onCompactionItem(item: Line | undefined, ord: string, envelope?: Line): void {
    const startedAt = typeof envelope?.started_at_ms === 'number' ? envelope.started_at_ms : undefined;
    const completedAt = typeof envelope?.completed_at_ms === 'number' ? envelope.completed_at_ms : undefined;
    const durationMs = startedAt !== undefined && completedAt !== undefined && completedAt >= startedAt ? Math.floor(completedAt - startedAt) : undefined;
    const cur = this.activeCompaction;
    if (cur) {
      if (durationMs !== undefined && cur.durationMs === undefined) {
        cur.durationMs = durationMs;
        this.emit({
          t: 'session.compacted',
          scope: 'context',
          status: 'completed',
          compactionId: cur.compactionId,
          ...(cur.preTokens !== undefined ? { preTokens: cur.preTokens } : {}),
          ...(cur.summary !== undefined ? { summary: cur.summary } : {}),
          ...(cur.summaryTruncated ? { summaryTruncated: true } : {}),
          ...(cur.summaryChars !== undefined ? { summaryChars: cur.summaryChars } : {}),
          durationMs: cur.durationMs,
        });
      }
      return;
    }
    const compId = typeof item?.id === 'string' && item.id ? `compaction:${item.id}` : `compaction:${this.o.fileKey}:${ord}`;
    this.activeCompaction = { compactionId: compId, ...(durationMs !== undefined ? { durationMs } : {}) };
    this.emitCompaction(compId, this.activeCompaction);
  }

  private emitDetailNotice(message: string, itemId?: string): void {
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

  private emitCompaction(
    itemId: string,
    meta?: { preTokens?: number; postTokens?: number; summary?: string; summaryTruncated?: true; summaryChars?: number; durationMs?: number },
  ): void {
    this.emit({
      t: 'session.compacted',
      scope: 'context',
      status: 'completed',
      compactionId: itemId,
      ...(meta?.preTokens !== undefined ? { preTokens: meta.preTokens } : {}),
      ...(meta?.postTokens !== undefined ? { postTokens: meta.postTokens } : {}),
      ...(meta?.summary !== undefined ? { summary: meta.summary } : {}),
      ...(meta?.summaryTruncated ? { summaryTruncated: true } : {}),
      ...(meta?.summaryChars !== undefined ? { summaryChars: meta.summaryChars } : {}),
      ...(meta?.durationMs !== undefined ? { durationMs: meta.durationMs } : {}),
    });
    this.emit({ t: 'item.completed', item: { itemId, type: 'compaction', title: 'compacted the conversation', status: 'completed' } }, itemId);
    this.emit({ t: 'notice', code: 'compacting', message: 'the conversation was compacted' }, itemId);
  }

  private complete(status: 'completed' | 'interrupted' | 'failed' | 'ambiguous', error?: { code: string; retryable: boolean; message?: string }, durationMs?: number): void {
    for (const question of this.asyncQueue.values()) {
      if (question.requestId) {
        // Completion still carries this turn's cursor. Replay must produce the same number of
        // events, including one resolution per unanswered card, until the next line.
        this.completedQuestions.push({ fp: question.fp, requestId: question.requestId,
          state: question.done && !question.transcriptResolution ? 'screen' : 'transcript' });
      }
      if (question.requestId && !question.done) this.emit({ t: 'request.resolved', requestId: question.requestId, decision: null, by: { kind: 'harness' } });
    }
    this.asyncQueue.clear();
    const t = this.turn;
    if (!t) return;
    this.flushStart();
    if (t.lastWords && !t.finalEmitted && status !== 'ambiguous') {
      this.emit({ t: 'text.snapshot', text: t.lastWords, final: true });
      t.finalEmitted = true;
    }
    const whole = durationMs !== undefined ? { durationMs } : undefined;
    const end = observedEnd(status);
    this.emit({ t: 'turn.completed', turnId: t.turnId, status, ...(whole ? { usage: whole } : {}), ...(error ? { error } : {}), ...(end ? { end } : {}) });
    this.finishedTurns.add(t.turnId);
    this.turn = undefined;
  }

  private emit(said: Body, itemId?: string): void {
    // What the agent wrote names the model that wrote it: the turn's, as the transcript last said it.
    const body = withReplyModel(said, this.model);
    if (this.turn && !this.turn.startedEmitted && body.t !== 'turn.started') this.flushStart();
    const turnId = body.t === 'turn.started' || body.t === 'turn.completed' ? body.turnId : this.turn?.turnId;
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
