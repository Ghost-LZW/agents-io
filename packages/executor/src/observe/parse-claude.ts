import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { claudeExecution, claudeFullSizes, claudeRefusalDetails, claudeRefusalSystem, claudeToolBlock, claudeSubagentDetail, claudeTaskNotification, clipText, displayPath, fileChangeCounts, inputSummary, itemDetail, itemTitle, itemType, mcpTool, notificationRun, oneLine, planSteps, preview, REPORT_CLIP, resultPreviewText } from '@agents-io/harness-claude-code';
import { taskItemId, blockedNotice, clipCompactionSummary, withReplyModel, parseModelContextWindow, peerBodyOf, peerMessageOf, type Body, type ContentBlock, type ContextUsage, type HarnessEvent, type ItemMedia, type ItemSender, type ItemSummary, type PeerMessage, type RequestQuestion } from '@agents-io/protocol';
import { observedEnd } from './end.js';
import { promptImages, type PromptImage, type PutBlob } from './prompt-images.js';

/*
 * Claude Code transcript lines → session events, passively (docs/design/observe-only §4.3, §4.5,
 * §4.7). An allow-list: a line type or value not handled here emits nothing (account lines such as
 * `session-owner` included, OV-1). Deterministic: the same lines give the same events and ids, never
 * byte offsets, and a turn's id comes from its opening line alone (`o:<turnPromptId>`, else
 * `o:<promptId>`, else `o:<fileKey>:<uuid>`), so a turn read again from its start, by a fresh parser,
 * gets the same ids.
 *
 * Shapes, as Claude Code 2.1 writes them: one content block per `assistant` line, several lines
 * sharing a `message.id` (their reasoning and text are buffered until that message closes, so one
 * message gives one reasoning item and one text); `tool_result` blocks arrive in `user` lines that
 * are never a turn's start; a prompt typed while a turn runs is an `attachment` `queued_command`
 * when the running turn takes it, a `user` line with `promptSource: "queued"` when it starts a turn
 * of its own (one or the other, never both); `system` `turn_duration` ends a turn.
 */

type Line = Record<string, any>;

export interface ClaudeParserOptions {
  /** §4.7: 8 base32 characters of a hash of the native id and the transcript's file name. */
  fileKey: string;
  /** For display paths in tool results. */
  cwd?: string;
  /** `result.preview` length. Default 400. */
  previewChars?: number;
  /**
   * A subagent's own transcript (`<session>/subagents/agent-<id>.jsonl`, every line `isSidechain`):
   * its lines are read as a session's (`readItemChildren`, observe/subagents.ts).
   */
  sidechain?: boolean;
  /**
   * The Claude Code session id of the process with this pid on this machine, while it runs: the
   * sender of a cross-session message (`origin.verifiedPeerPid`) is then named by its session too
   * (`ItemSummary.from.nativeId`). Unknown when absent or once the sender has exited.
   */
  peerSessionOf?: (pid: number) => string | undefined;
  /**
   * Puts an image a prompt carried into the host's blob store (HX-13): the prompt's item then names it
   * in `content` (an `image` block with its ref). Absent: prompt images stay references (`media`).
   */
  putBlob?: PutBlob;
  now?: () => number;
}

/** How long a thinking block's `result.preview` is (the rest: `session.item.full`, part `text`). */
const THINKING_PREVIEW = 1200;
/** The subagent calls remembered for their background run's end (a notification may come many turns later). */
const SUBAGENTS_KEPT = 256;

/** Tighter is lower; an unknown mode never counts as a tightening. */
const MODE_RANK: Record<string, number> = { plan: 0, default: 1, acceptEdits: 2, auto: 3, dontAsk: 4, bypassPermissions: 5 };

const PASTED = /<\/?pasted_content\b[^>]*>/g;
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
const INTERRUPTED = /^\[Request interrupted by user/;
const CONTINUED = 'This session is being continued';
const TITLE_MAX = 200;
const FULL_PROMPT_MAX = 24_000;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.heif', '.bmp', '.tif', '.tiff']);

/** What a `user` line is. */
type UserKind =
  | { k: 'results'; blocks: Line[]; interrupted: boolean }
  | { k: 'interrupted' }
  | { k: 'compact'; summaryText: string; compactedTurns?: number }
  | { k: 'open'; initiator: 'foreign' | 'harness'; title: string; notice?: string; fullText?: string; media?: ItemMedia[]; images?: PromptImage[]; from?: ItemSender }
  | { k: 'none' };

function imageRefOf(b: Line, source: ItemMedia['source']): ItemMedia | undefined {
  if (b?.type !== 'image') return undefined;
  const s = b.source as Line | undefined;
  const mime = typeof s?.media_type === 'string' && s.media_type ? s.media_type : typeof b.mime_type === 'string' && b.mime_type ? b.mime_type : undefined;
  const path = typeof s?.path === 'string' && s.path ? s.path : typeof b.path === 'string' && b.path ? b.path : undefined;
  // Base64 length → approximate decoded byte size; never carry raw image bytes.
  const bytes = typeof s?.data === 'string' && s.data.length > 0 ? Math.floor((s.data.length * 3) / 4) : undefined;
  return { kind: 'image', source, ...(mime ? { mime } : {}), ...(path ? { path } : {}), ...(bytes !== undefined ? { bytes } : {}) };
}

/** An image block of a prompt as it is written (inline base64, or a path): what `promptImages` puts in the store. */
function promptImageOf(b: Line): PromptImage | undefined {
  if (b?.type !== 'image') return undefined;
  const s = b.source as Line | undefined;
  const mime = typeof s?.media_type === 'string' && s.media_type ? s.media_type : typeof b.mime_type === 'string' && b.mime_type ? b.mime_type : undefined;
  const path = typeof s?.path === 'string' && s.path ? s.path : typeof b.path === 'string' && b.path ? b.path : undefined;
  const data = typeof s?.data === 'string' && s.data ? s.data : undefined;
  return { ...(mime ? { mime } : {}), ...(path ? { path } : {}), ...(data ? { data } : {}) };
}

function textOf(content: unknown, source: ItemMedia['source'] = 'user'): { text?: string; images: number; media: ItemMedia[]; raw: PromptImage[] } {
  if (typeof content === 'string') return { text: content, images: 0, media: [], raw: [] };
  if (!Array.isArray(content)) return { images: 0, media: [], raw: [] };
  const texts = content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text as string);
  const media = content.map((b) => imageRefOf(b, source)).filter((m): m is ItemMedia => m !== undefined);
  const raw = source === 'user' ? content.map((b) => promptImageOf(b)).filter((m): m is PromptImage => m !== undefined) : [];
  return { ...(texts.length ? { text: texts.join('\n') } : {}), images: media.length, media, raw };
}

const unwrap = (s: string) => s.replace(SYSTEM_REMINDER, '').replace(PASTED, '').trim();

function promptTitle(text: string | undefined, images: number): string {
  const t = oneLine(unwrap(text ?? ''), TITLE_MAX);
  const img = images ? `[${images} image${images > 1 ? 's' : ''}]` : '';
  return [t, img].filter(Boolean).join(' ') || '(empty)';
}

function fullPromptOf(text: string | undefined, title: string): string | undefined {
  const plain = unwrap(text ?? '');
  if (!plain || plain === title) return undefined;
  return plain.length > FULL_PROMPT_MAX ? plain.slice(0, FULL_PROMPT_MAX) : plain;
}

/**
 * A message another agent sent (a Claude Code peer's, agents-io's): its words as the item's title
 * and text, its sender as `from`. Claude Code gives the words alone in `origin.body` and the
 * sender's name in `origin.name`; else they are read from the wrapped text.
 */
function peerOf(origin: Line | undefined, text: string | undefined): PeerMessage | undefined {
  if (origin?.kind === 'peer' && typeof origin.body === 'string' && origin.body.trim()) {
    return peerBodyOf(origin.body, typeof origin.name === 'string' ? origin.name : undefined);
  }
  return claudePeerMessageOf(text);
}

/** Claude Code's cross-session message: alone, or after its one line of preface ("Another Claude session sent a message:"); a note may follow. */
const CROSS_SESSION = /^(?:Another Claude session sent a message[^\n<]*:\s*)?<cross-session-message\b([^>]*)>([\s\S]*?)<\/cross-session-message>/;

const xmlAttr = (attrs: string, key: string): string | undefined => {
  const m = new RegExp(`(?:^|\\s)${key}="([^"]*)"`).exec(attrs);
  return m ? m[1]!.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : undefined;
};

/**
 * The message from another agent a Claude Code prompt is: Claude Code's cross-session message
 * (`SendMessage` to another session; `<cross-session-message from="…" from-name="<name>" …>` around
 * the words), its sender named by `from-name` unless the words carry agents-io's stamp (whose sender
 * wins), or any of agents-io's own shapes (`peerMessageOf`); undefined for any other text.
 */
export function claudePeerMessageOf(text: string | undefined): PeerMessage | undefined {
  const t = text?.trim();
  if (!t) return undefined;
  const cross = CROSS_SESSION.exec(t);
  if (cross) return peerBodyOf(cross[2]!, xmlAttr(cross[1]!, 'from-name'));
  return peerMessageOf(t);
}

function peerOpen(m: PeerMessage, initiator: 'foreign' | 'harness', media: ItemMedia[] = [], images: PromptImage[] = []): UserKind {
  const title = promptTitle(m.body, media.length);
  const fullText = fullPromptOf(m.body, title);
  return { k: 'open', initiator, title, ...(fullText ? { fullText } : {}), ...(media.length ? { media, images } : {}), from: { kind: 'agent', ...(m.name ? { name: m.name } : {}) } };
}

function classifyUser(v: Line): UserKind {
  const content = v.message?.content;
  const { text, images, media, raw } = textOf(content, 'user');
  if (Array.isArray(content) && content.some((b) => b?.type === 'tool_result')) {
    return { k: 'results', blocks: content.filter((b) => b?.type === 'tool_result'), interrupted: !!text && INTERRUPTED.test(text) };
  }
  if (text === undefined && !images) return { k: 'none' };
  const plainCheck = unwrap(text ?? '');
  if (v.isCompactSummary === true || text?.startsWith(CONTINUED) || plainCheck.startsWith(CONTINUED)) {
    const compactedTurns = Array.isArray(v.summarizedTurnPromptUuids) ? v.summarizedTurnPromptUuids.length : undefined;
    return { k: 'compact', summaryText: plainCheck || (text ?? '').trim(), ...(compactedTurns !== undefined ? { compactedTurns } : {}) };
  }
  if (text !== undefined && INTERRUPTED.test(text)) return { k: 'interrupted' };
  const origin = v.origin?.kind;
  const source = v.promptSource;
  // A peer agent's message (written as meta) wakes the agent by itself: not the person's prompt, but a message, with
  // who sent it (`from`) and its words without Claude Code's wrapper. A background task's notification is a quiet notice.
  if (origin === 'peer') {
    const m = peerOf(v.origin, text);
    return m ? peerOpen(m, 'harness', media, raw) : { k: 'open', initiator: 'harness', title: 'a message from another agent', notice: 'a message from another agent' };
  }
  if (v.isMeta === true) return { k: 'none' };
  if (origin === 'task-notification') return { k: 'open', initiator: 'harness', title: 'a background task finished', notice: 'a background task finished' };
  if (source === 'system' || source === 'sdk') {
    if (source === 'system') return { k: 'open', initiator: 'harness', title: 'a system prompt', notice: 'a system prompt' };
    const title = promptTitle(text, images);
    const fullText = fullPromptOf(text, title);
    return { k: 'open', initiator: 'harness', title, ...(fullText ? { fullText } : {}), ...(media.length ? { media, images: raw } : {}) };
  }
  const plain = unwrap(text ?? '');
  // A message from another agent typed into the terminal (agents-io's stamp or wake line) is still what the terminal
  // took as typed (`foreign`); a cross-session message written as a plain prompt (no `origin`) woke the agent by itself.
  const peer = claudePeerMessageOf(plain);
  if (peer) return peerOpen(peer, CROSS_SESSION.test(plain) ? 'harness' : 'foreign', media, raw);
  // Noise the terminal writes as user lines: system reminders, slash-command records and their output, caveats, instruction files.
  if (!images && (!plain || plain.startsWith('<') || plain.startsWith('# AGENTS.md') || plain.startsWith('Caveat: '))) return { k: 'none' };
  const title = promptTitle(text, images);
  const fullText = fullPromptOf(text, title);
  return { k: 'open', initiator: 'foreign', title, ...(fullText ? { fullText } : {}), ...(media.length ? { media, images: raw } : {}) };
}

/** What a line says that typed input may have become (observe-only §5.3 step 6, the receipt). */
export type ClaudeInputLine =
  /** A prompt typed in the terminal (or queued behind a running turn and started as its own). */
  | { k: 'prompt'; text: string }
  /** A slash command's record (`<command-name>/x</command-name>`): noise to the parser, a receipt here. */
  | { k: 'command'; name: string }
  /** A local command's output (`<local-command-stdout>`). */
  | { k: 'stdout'; text: string }
  /** A prompt typed while a turn ran, taken into that turn (`queued_command`). */
  | { k: 'queued'; text: string }
  /** A prompt typed while a turn ran, put in the terminal's own queue (`queue-operation` `enqueue`): noise to the parser. */
  | { k: 'enqueued'; text: string }
  /** A compaction's boundary (`/compact`). */
  | { k: 'compact' };

const COMMAND_NAME = /<command-name>\s*(\/[^<\s]+)\s*<\/command-name>/;
const LOCAL_STDOUT = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/;

/** Claude Code's answer to `/model <id>`: "Set model to `<id>`" (and, on newer ones, "and saved as your default…"). */
const MODEL_SET = /^Set model to `([^`\s]{1,200})`/;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * The model id a main-thread `/model` answer names (`<local-command-stdout>Set model to \`gemini-4-neon[1m]\``), or
 * undefined: none, or a label with a blank ("Set model to \`Opus 5.5\`", an alias's), which is no model id.
 */
export function modelSetBy(value: unknown): string | undefined {
  const v = value as Line | null;
  if (!v || typeof v !== 'object' || v.type !== 'user' || v.isSidechain === true) return undefined;
  if (classifyUser(v).k !== 'none') return undefined;
  const { text } = textOf(v.message?.content);
  if (text === undefined) return undefined;
  const out = LOCAL_STDOUT.exec(text);
  return out ? MODEL_SET.exec(out[1]!.replace(ANSI, '').trim())?.[1] : undefined;
}

/** A main-thread line as the receipt of typed input reads it; undefined for anything else. */
export function claudeInputLine(value: unknown): ClaudeInputLine | undefined {
  const v = value as Line | null;
  if (!v || typeof v !== 'object' || v.isSidechain === true) return undefined;
  if (v.type === 'system' && v.subtype === 'compact_boundary') return { k: 'compact' };
  if (v.type === 'queue-operation') return v.operation === 'enqueue' && typeof v.content === 'string' ? { k: 'enqueued', text: unwrap(v.content) } : undefined;
  if (v.type === 'attachment') {
    const a = v.attachment as Line | undefined;
    if (a?.type !== 'queued_command' || a.isMeta === true) return undefined;
    const text = textOf(a.prompt).text;
    return text !== undefined ? { k: 'queued', text: unwrap(text) } : undefined;
  }
  if (v.type !== 'user') return undefined;
  const u = classifyUser(v);
  const { text } = textOf(v.message?.content);
  if (u.k === 'open') return u.initiator === 'foreign' && text !== undefined ? { k: 'prompt', text: unwrap(text) } : undefined;
  if (u.k !== 'none' || text === undefined) return undefined;
  const cmd = COMMAND_NAME.exec(text);
  if (cmd) return { k: 'command', name: cmd[1]! };
  const out = LOCAL_STDOUT.exec(text);
  return out ? { k: 'stdout', text: out[1]!.trim() } : undefined;
}

/** A line that starts a turn (for `findOpening`): a typed, queued or background prompt. */
export function claudeOpensTurn(value: unknown): boolean {
  const v = value as Line | null;
  if (!v || typeof v !== 'object' || v.type !== 'user' || v.isSidechain === true) return false;
  return classifyUser(v).k === 'open';
}

/** A line whose tool call carries a plan. */
export function claudeIsPlan(value: unknown): boolean {
  const v = value as Line | null;
  if (!v || v.type !== 'assistant' || v.isSidechain === true || !Array.isArray(v.message?.content)) return false;
  return v.message.content.some((b: Line) => b?.type === 'tool_use' && planSteps(String(b.name), b.input) !== undefined);
}

const CLAUDE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

/**
 * Claude Code's `continued-in` marker written at the end of an interactive transcript when the
 * session is parked into a background daemon PTY (`parkedJobId`). Returns the continuation's
 * session id when valid and distinct from the current line's `sessionId`.
 */
export function claudeContinuedIn(value: unknown): string | undefined {
  const v = value as Line | null;
  if (!v || typeof v !== 'object' || v.type !== 'continued-in') return undefined;
  const next = v.continuedInSessionId;
  if (typeof next !== 'string' || !CLAUDE_SESSION_ID_RE.test(next)) return undefined;
  if (typeof v.sessionId === 'string' && v.sessionId === next) return undefined;
  return next;
}

export const CLAUDE_PLAN_HINT = '"TodoWrite"';

function levelOf(b: Body): HarnessEvent['level'] {
  switch (b.t) {
    case 'permission.mode':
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

interface Turn {
  turnId: string;
  /** The text since the last tool call: the current assistant message so far. */
  lastWords?: string;
  /** `message.id` → its last usage. */
  usage: Map<string, Record<string, unknown>>;
  /** Latest non-synthetic assistant message's single-call context occupancy paired atomically with its explicit window limit & source (never guessed) and timestamp. */
  lastContext?: ContextUsage;
  apiError?: string;
  idleFailureId?: string;
  /** The turn's API error is a refusal (Claude Code gave up on a refused message): it fails as `refusal`. */
  refusalError?: boolean;
  /** A refusal of this turn was told (`notice` `blocked`): Claude Code's retry of it is the same refusal. */
  refusalTold?: boolean;
  /**
   * The model's provider refused a message of this turn and what Claude Code does about it is not known yet: it goes
   * on once, falls back to another model, or gives up. Told when one of those shows (`refusal`).
   */
  refused?: { kind?: string; reason?: string };
  lastStop?: string | null;
  /** Files this turn changed so far, path → +/- lines (`diff.updated` sends the whole set each time). */
  diff?: Map<string, { added: number; removed: number }>;
}

interface Pending {
  msgId: string;
  thinking: string[];
  thinkingKey?: string;
  text: string[];
  ts: number;
  /** The model that wrote the message (`ItemSummary.model`): the parser's may have moved on when it is flushed. */
  model?: string;
}

interface OpenTool {
  item: ItemSummary;
  name: string;
  input: unknown;
}

export class ClaudeTranscriptParser {
  private turn: Turn | undefined;
  private pending: Pending | undefined;
  private readonly tools = new Map<string, OpenTool>();
  private lastBadRequestId?: string;
  private timed = false;
  /** The mode the terminal is in, and the last one reported. */
  private mode: string | undefined;
  private reported: string | undefined;
  private model = '';
  /** A `compact_boundary` was seen: remember its metadata to attach the immediately following summary text. */
  private compacted = false;
  private lastCompaction:
    | { compactionId: string; trigger?: 'auto' | 'manual'; preTokens?: number; postTokens?: number; durationMs?: number }
    | undefined;
  private results = 0;
  private out: HarnessEvent[] = [];
  private ts = 0;
  /** Background subagent calls whose run goes on after their call returned, by call id, with the turn they were in. */
  private readonly subagents = new Map<string, { item: ItemSummary; turnId?: string }>();

  constructor(private readonly o: ClaudeParserOptions) {}

  /** Update the fallback `fileKey` after a seamless transcript continuation (`continued-in`). */
  setFileKey(fileKey: string): void {
    this.o.fileKey = fileKey;
  }

  /** The background subagent and workflow calls still running (call id → the turn they were made in). */
  get runningSubagents(): ReadonlyMap<string, { item: ItemSummary; turnId?: string }> {
    return this.subagents;
  }

  private rememberSubagent(id: string, item: ItemSummary): void {
    this.subagents.delete(id);
    this.subagents.set(id, { item, ...(this.turn ? { turnId: this.turn.turnId } : {}) });
    while (this.subagents.size > SUBAGENTS_KEPT) {
      const oldest = this.subagents.keys().next().value;
      if (oldest === undefined) break;
      this.subagents.delete(oldest);
    }
  }

  /**
   * A `<task-notification>` that ends a background command, subagent, or workflow this parser saw
   * launched: the call's item again, its run ended, with the report (`item.completed` of the same
   * item, in the turn it was made in).
   */
  private subagentEnded(content: unknown): void {
    const text = textOf(content).text ?? '';
    const n = claudeTaskNotification(text);
    if (!n) return;
    const id = taskItemId(n.toolUseId);
    const known = this.subagents.get(id);
    if (!known || (known.item.execution?.jobId && n.taskId && known.item.execution.jobId !== n.taskId)) return;
    this.emitBackgroundEnd(id, known, notificationRun(n.status), (n.result ?? n.summary ?? '').trim());
  }

  /**
   * A successful `TaskStop` / `KillShell` tool result ends the tracked background command or
   * subagent whose job/agent id matches, emitting `run: 'killed'` in its original turn.
   */
  private backgroundStopped(input: unknown, toolUseResult: unknown, reportText: string): void {
    const resObj = toolUseResult && typeof toolUseResult === 'object' && !Array.isArray(toolUseResult) ? (toolUseResult as Record<string, unknown>) : undefined;
    const inObj = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
    const pickId = (val: unknown): string | undefined => (typeof val === 'string' && val.trim() ? val.trim() : undefined);
    const taskId = pickId(resObj?.task_id) ?? pickId(resObj?.shell_id) ?? pickId(inObj?.task_id) ?? pickId(inObj?.shell_id);
    if (!taskId) return;
    let match: [string, { item: ItemSummary; turnId?: string }] | undefined;
    for (const entry of this.subagents) {
      const [, known] = entry;
      const d = known.item.detail?.kind === 'subagent' ? known.item.detail : undefined;
      if (known.item.execution?.jobId !== taskId && d?.agentId !== taskId) continue;
      if (match) return;
      match = entry;
    }
    if (!match) return;
    const msg = pickId(resObj?.message) ?? reportText.trim();
    this.emitBackgroundEnd(match[0], match[1], 'killed', msg);
  }

  private emitBackgroundEnd(id: string, known: { item: ItemSummary; turnId?: string }, run: 'completed' | 'failed' | 'killed', report: string): void {
    this.subagents.delete(id);
    const d = known.item.detail as Record<string, unknown> | undefined;
    const p = report ? preview(report, this.o.previewChars ?? 400) : undefined;
    const item: ItemSummary = {
      ...known.item,
      status: run === 'completed' ? 'completed' : 'failed',
      ...(p ? { result: { preview: p.preview, truncated: p.truncated, isError: run !== 'completed' } } : {}),
      ...(known.item.execution?.background
        ? { execution: { ...known.item.execution, run } }
        : { detail: { ...(d ?? {}), kind: 'subagent', background: true, run, ...(report ? { report: clipText(report, REPORT_CLIP) } : {}) } as ItemSummary['detail'] }),
      ...(p?.truncated ? { full: { ...(known.item.full ?? {}), result: Buffer.byteLength(report, 'utf8') } } : {}),
    };
    this.out.push({
      ts: this.ts,
      ...(known.turnId !== undefined ? { turnId: known.turnId } : {}),
      itemId: id,
      level: 'detail',
      audience: 'commentary',
      durability: 'durable',
      body: { t: 'item.completed', item },
    });
  }

  get turnOpen(): boolean {
    return this.turn !== undefined;
  }

  get turnId(): string | undefined {
    return this.turn?.turnId;
  }

  /** How many tool results it has read (a menu answered: its tool ran; `cards.ts` ties a card to this). */
  get toolResults(): number {
    return this.results;
  }

  /** The model of the last main-thread assistant line read (not a side chain's, not `<synthetic>`); undefined before one. */
  get modelId(): string | undefined {
    return this.model || undefined;
  }

  /** The events one transcript line gives. */
  line(value: unknown): HarnessEvent[] {
    this.out = [];
    const v = value as Line | null;
    if (!v || typeof v !== 'object' || (v.isSidechain === true && !this.o.sidechain)) return this.out;
    const ts = typeof v.timestamp === 'string' ? Date.parse(v.timestamp) : NaN;
    this.ts = Number.isFinite(ts) ? ts : (this.o.now ?? Date.now)();
    switch (v.type) {
      case 'user':
        this.onUser(v);
        break;
      case 'assistant':
        this.onAssistant(v);
        break;
      case 'system':
        if (this.turn && (v.subtype === 'api_retry' || v.subtype === 'api_error')) this.turn.idleFailureId = undefined;
        if (v.subtype === 'turn_duration') {
          this.timed = true;
          this.complete('completed', undefined, typeof v.durationMs === 'number' ? v.durationMs : undefined);
        }
        else if (v.subtype === 'compact_boundary') this.compaction(v, true);
        else if (typeof v.subtype === 'string' && v.subtype.startsWith('model_refusal_')) this.refusalSystem(v);
        break;
      case 'attachment':
        this.onAttachment(v);
        break;
      case 'permission-mode':
        if (typeof v.permissionMode === 'string') this.setMode(v.permissionMode);
        break;
      default:
        break;
    }
    return this.out;
  }

  /**
   * A line before where reading starts (a reopen, §4.6): only the state that crosses turns (the
   * terminal's mode, the last model, whether turns end on `turn_duration`) is taken from it; it
   * emits nothing, so the events read after it are the ones a parser that read everything gives.
   */
  prime(value: unknown): void {
    const v = value as Line | null;
    if (!v || typeof v !== 'object' || (v.isSidechain === true && !this.o.sidechain)) return;
    if (v.type === 'system' && v.subtype === 'turn_duration') this.timed = true;
    else if (v.type === 'permission-mode' && typeof v.permissionMode === 'string') this.mode = v.permissionMode;
    else if (v.type === 'user' && typeof v.permissionMode === 'string' && classifyUser(v).k === 'open') this.mode = v.permissionMode;
    else if (v.type === 'assistant' && typeof v.message?.model === 'string' && v.message.model && v.message.model !== '<synthetic>') this.model = v.message.model;
    else if (v.type === 'user') {
      const set = modelSetBy(v);
      if (set !== undefined) this.model = set;
    }
    // What a turn start reports as `previous` is what the terminal was in before it.
    if (this.mode !== undefined && v.type === 'user' && classifyUser(v).k === 'open') this.reported = this.mode;
  }

  /** The plan line found before the opening (§4.2): only its plan, outside any turn. */
  plan(value: unknown): HarnessEvent[] {
    this.out = [];
    const v = value as Line | null;
    for (const b of (v?.message?.content ?? []) as Line[]) {
      const steps = b?.type === 'tool_use' ? planSteps(String(b.name), b.input) : undefined;
      if (steps) this.emit({ t: 'plan.updated', steps });
    }
    return this.out;
  }

  get idleFailureId(): string | undefined {
    return this.tools.size === 0 ? this.turn?.idleFailureId : undefined;
  }

  confirmIdleFailure(failureId: string): HarnessEvent[] {
    if (failureId !== this.idleFailureId) return [];
    this.out = [];
    this.ts = (this.o.now ?? Date.now)();
    this.complete('completed');
    return this.out;
  }

  idle(): HarnessEvent[] {
    this.out = [];
    this.ts = (this.o.now ?? Date.now)();
    if (!this.timed && this.turn && this.tools.size === 0 && (this.turn.lastStop === 'end_turn' || this.turn.lastStop === 'refusal')) this.complete('completed');
    return this.out;
  }

  /**
   * The message still buffered, out now (its reasoning and its words): a subagent's record read to
   * its current end (observe/subagents.ts), where no next line closes the last message yet.
   */
  settle(): HarnessEvent[] {
    this.out = [];
    this.flush();
    return this.out;
  }

  /** The conversation ended under the observer: the process exited, or `/clear` started another one. */
  end(why: 'process_exited' | 'conversation_cleared'): HarnessEvent[] {
    this.out = [];
    this.ts = (this.o.now ?? Date.now)();
    // An agent that finished its last message (`end_turn`, no tool open) and exited before the idle signal came (a
    // short-lived worker in a workflow) finished its turn normally.
    if (why === 'process_exited' && this.turn && this.tools.size === 0 && (this.turn.lastStop === 'end_turn' || this.turn.lastStop === 'refusal')) this.complete('completed');
    else if (why === 'process_exited') this.complete('ambiguous', { code: 'process_exited', retryable: false, message: 'the terminal agent exited' });
    else this.complete('interrupted', { code: 'conversation_cleared', retryable: false, message: 'the conversation was cleared in the terminal' });
    return this.out;
  }

  // ---------- lines ----------

  private onUser(v: Line): void {
    const u = classifyUser(v);
    switch (u.k) {
      case 'results':
        this.flush();
        // The line's record of a denial (`toolDenialKind`, `permissionDecision`) is its result's when it holds only one.
        for (const b of u.blocks) this.result(b, v, u.blocks.length === 1);
        if (u.interrupted) this.complete('interrupted');
        return;
      case 'interrupted':
        this.complete('interrupted');
        return;
      case 'compact': {
        const clipped = clipCompactionSummary(u.summaryText);
        if (!this.compacted) {
          this.compaction(v, false, {
            ...(clipped ?? {}),
            ...(u.compactedTurns !== undefined ? { compactedTurns: u.compactedTurns } : {}),
          });
        } else if (clipped || u.compactedTurns !== undefined) {
          const prev = this.lastCompaction;
          this.emit({
            t: 'session.compacted',
            scope: 'context',
            status: 'completed',
            ...(prev ?? { compactionId: typeof v.uuid === 'string' && v.uuid ? `compaction:${v.uuid}` : `compaction:${this.o.fileKey}:${this.ts}` }),
            ...(clipped ?? {}),
            ...(u.compactedTurns !== undefined ? { compactedTurns: u.compactedTurns } : {}),
          });
        }
        this.compacted = false;
        this.lastCompaction = undefined;
        const chars = clipped?.summaryChars ?? 0;
        const msg = chars > 0 ? `compaction summary (${chars} chars)` : 'compaction summary';
        this.emitDetailNotice(msg, typeof v.uuid === 'string' ? `summary:${v.uuid}` : undefined);
        return;
      }
      case 'open': {
        this.compacted = false;
        this.lastCompaction = undefined;
        if (v.origin?.kind === 'task-notification') this.subagentEnded(v.message?.content);
        const base = typeof v.turnPromptId === 'string' ? v.turnPromptId : typeof v.promptId === 'string' ? v.promptId : undefined;
        this.open(v, u.initiator, base);
        if (u.notice !== undefined) {
          const turnId = this.turn?.turnId;
          this.out.push({
            ts: this.ts,
            ...(turnId !== undefined ? { turnId } : {}),
            level: 'detail',
            audience: 'status',
            durability: 'durable',
            body: { t: 'notice', code: 'other', message: u.notice },
          });
          return;
        }
        if (typeof v.uuid === 'string') {
          const from = this.sender(u.from, v.origin);
          this.emit(
            {
              t: 'item.completed',
              item: {
                itemId: `user:${v.uuid}:0`,
                type: 'user_message',
                title: u.title,
                status: 'completed',
                ...(u.fullText !== undefined ? { inputSummary: u.fullText } : {}),
                ...this.promptMedia(u.media, u.images),
                ...(from ? { from } : {}),
              },
            },
            `user:${v.uuid}:0`,
          );
        }
        return;
      }
      default: {
        // `/model <id>` typed into its terminal (by a person, or from here): what it runs from now on, read back from
        // the terminal's own answer before its next reply says it.
        const set = modelSetBy(v);
        if (set !== undefined) this.model = set;
        this.flush();
      }
    }
  }

  private onAttachment(v: Line): void {
    const a = v.attachment as Line | undefined;
    if (a?.type !== 'queued_command') return;
    const origin = a.origin?.kind;
    // A background task completion delivered into an active turn arrives as a queued_command attachment.
    if (origin === 'task-notification' || a.commandMode === 'task-notification') {
      this.subagentEnded(a.prompt);
      return;
    }
    // A peer agent's message that came while a turn ran (written as meta): taken by that turn, shown as the message it is.
    const peer = origin === 'peer' ? peerOf(a.origin, textOf(a.prompt).text) : undefined;
    if (!peer && (a.isMeta === true || !(origin === 'human' || (origin === undefined && a.commandMode === 'prompt')))) return;
    if (typeof v.uuid !== 'string') return;
    // Taken by the running turn, or (none running) a turn of its own.
    if (!this.turn) this.open(v, peer ? 'harness' : 'foreign', undefined);
    else this.flush();
    const { text, images, media, raw } = textOf(a.prompt, 'user');
    const itemId = `user:${v.uuid}:0`;
    const u = peer ? peerOpen(peer, 'harness', media, raw) : undefined;
    const title = u?.k === 'open' ? u.title : promptTitle(text, images);
    const fullText = u?.k === 'open' ? u.fullText : fullPromptOf(text, title);
    const from = u?.k === 'open' ? this.sender(u.from, a.origin) : undefined;
    this.emit(
      {
        t: 'item.completed',
        item: {
          itemId,
          type: 'user_message',
          title,
          status: 'completed',
          ...(fullText !== undefined ? { inputSummary: fullText } : {}),
          ...this.promptMedia(media, raw),
          ...(from ? { from } : {}),
        },
      },
      itemId,
    );
  }

  /** A prompt's images (HX-13): in the host's store as `content` blocks where `putBlob` takes them, else references (`media`). */
  private promptMedia(media: ItemMedia[] | undefined, images: PromptImage[] | undefined): { media?: ItemMedia[]; content?: ContentBlock[] } {
    if (!media?.length) return {};
    if (!this.o.putBlob || !images?.length) return { media };
    const p = promptImages(images, this.o.putBlob);
    return { ...(p.content.length ? { content: p.content } : {}), ...(p.media.length ? { media: p.media } : {}) };
  }

  /** A message's sender, with its Claude Code session when the sending process is known here (`peerSessionOf`). */
  private sender(from: ItemSender | undefined, origin: Line | undefined): ItemSender | undefined {
    if (!from) return undefined;
    const pid = origin?.kind === 'peer' ? origin.verifiedPeerPid : undefined;
    const nativeId = typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? this.o.peerSessionOf?.(pid) : undefined;
    return nativeId ? { ...from, nativeId } : from;
  }

  private onAssistant(v: Line): void {
    const m = v.message as Line | undefined;
    if (!m || !Array.isArray(m.content)) return;
    if (this.lastBadRequestId && v.uuid === this.lastBadRequestId) return;
    if (!this.turn) this.open(v, 'harness', undefined); // output no prompt started: the agent went on by itself
    const turn = this.turn!;
    turn.idleFailureId = undefined;
    if (typeof m.model === 'string' && m.model && m.model !== '<synthetic>') this.model = m.model;
    if (v.isApiErrorMessage === true || v.apiError !== undefined) {
      this.flush();
      const said = textOf(m.content).text;
      const msg = v.apiErrorStatus === 400 ? 'API Error: 400' : oneLine((said ?? '').split('\n')[0] || `API error${typeof v.error === 'string' ? `: ${v.error}` : ''}`, 300);
      turn.apiError = msg;
      // Claude Code gave up on a refused message ("API Error: … safeguards flagged this message"): the block says it.
      if (m.stop_reason === 'refusal' || typeof v.refusedMessageId === 'string') {
        turn.refusalError = true;
        this.refusal(turn, 'stopped', { reason: (said ?? '').split('\n\n')[0] || msg });
        return;
      }
      turn.lastStop = undefined;
      turn.refusalError = false;
      if (v.isApiErrorMessage === true && v.apiErrorStatus === 400 && m.model === '<synthetic>' && m.stop_reason === 'stop_sequence' && typeof v.uuid === 'string' && v.uuid) {
        this.lastBadRequestId = v.uuid;
        if (this.tools.size === 0 && v.retryable !== true && v.retryInMs === undefined) turn.idleFailureId = v.uuid;
      }
      this.emit({ t: 'notice', code: 'other', message: msg });
      return;
    }
    turn.apiError = undefined;
    // A message after a refusal that is not refused again: Claude Code went on by itself (once, or with another model).
    if (turn.refused && m.stop_reason !== 'refusal' && m.model !== '<synthetic>') this.refusal(turn, 'wentOn');
    const msgId = String(m.id ?? v.uuid);
    if (this.pending && this.pending.msgId !== msgId) this.flush();
    if (m.usage && typeof m.usage === 'object') {
      turn.usage.set(msgId, m.usage);
      if (m.model !== '<synthetic>') {
        const ctxUsed = claudeContextUsed(m.usage);
        if (ctxUsed !== undefined) {
          const pickWin = (...vals: unknown[]): number | undefined => {
            for (const x of vals) if (typeof x === 'number' && Number.isFinite(x) && x >= 1) return Math.round(x);
            return undefined;
          };
          const harnessLimit = pickWin(
            m.usage.context_window,
            m.usage.contextWindow,
            m.usage.model_context_window,
            v.context_window,
            v.contextWindow,
            v.model_context_window,
          );
          const modelName = typeof m.model === 'string' && m.model ? m.model : this.model;
          const requestedModel = typeof v.requestedModel === 'string' ? v.requestedModel : undefined;
          const modelLimit = harnessLimit === undefined ? (parseModelContextWindow(modelName) ?? parseModelContextWindow(requestedModel)) : undefined;
          const limit = harnessLimit ?? modelLimit;
          const limitSource = harnessLimit !== undefined ? ('harness' as const) : modelLimit !== undefined ? ('model' as const) : undefined;
          turn.lastContext = { used: ctxUsed, ...(limit !== undefined ? { limit, limitSource } : {}), updatedAt: this.ts };
        }
      }
    }
    const base = typeof v.apiBlockIndex === 'number' ? v.apiBlockIndex : 0;
    (m.content as Line[]).forEach((b, i) => {
      if (b?.type === 'thinking' || b?.type === 'redacted_thinking') {
        const p = this.pendingFor(msgId);
        p.thinking.push(typeof b.thinking === 'string' ? b.thinking : '');
        p.thinkingKey ??= `reasoning:${v.uuid}:${base + i}`;
      } else if (b?.type === 'text' && typeof b.text === 'string') {
        this.pendingFor(msgId).text.push(b.text);
      } else if (b?.type === 'tool_use' || b?.type === 'server_tool_use' || b?.type === 'mcp_tool_use') {
        this.flush();
        turn.lastWords = undefined; // what it said before a call is not its answer
        this.toolStarted(b);
      } else if (typeof b?.type === 'string' && b.type.endsWith('_tool_result') && b.tool_use_id !== undefined) {
        // A server tool's result (web search, web fetch, code execution) comes in the assistant message itself.
        const failed = typeof b.content?.type === 'string' && b.content.type.endsWith('_error');
        const said = failed ? String(b.content.error_code ?? 'error') : Array.isArray(b.content) ? `${b.content.length} result${b.content.length === 1 ? '' : 's'}` : '';
        this.result({ tool_use_id: b.tool_use_id, content: said, is_error: failed }, v);
      }
    });
    if (m.stop_reason !== undefined) turn.lastStop = m.stop_reason;
    // The model's provider refused this message. Claude Code may go on once, or with another model, or give up (the
    // lines after it say which); the turn ends where its lines say, failed `refusal` if nothing came after.
    if (m.stop_reason === 'refusal' && !turn.refusalTold) {
      turn.refused ??= claudeRefusalDetails(m);
      // A transcript that writes no turn's end (older Claude Code, which never went on after a refusal): it ends here.
      if (!this.timed) this.complete('failed', { code: 'refusal', retryable: false });
    }
  }

  /** The turn's refusal, told once with how it ended: Claude Code went on by itself, or the turn stopped on it. */
  private refusal(turn: Turn, how: 'wentOn' | 'stopped', more: { kind?: string; reason?: string } = {}): void {
    if (turn.refusalTold) return;
    turn.refusalTold = true;
    const was = turn.refused ?? {};
    turn.refused = undefined;
    this.flush();
    this.emit(blockedNotice({ by: 'policy', what: 'reply', ...was, ...more, ...(how === 'wentOn' ? { remedy: 'none' as const, wentOn: true as const } : { stopped: true as const }) }));
  }

  /** A `system` `model_refusal_*` line: another model answers (the harness went on), or Claude Code gave up. */
  private refusalSystem(v: Line): void {
    const b = claudeRefusalSystem(v);
    if (!b || !this.turn) return;
    const more = { ...(b.kind ? { kind: b.kind } : {}), ...(b.reason ? { reason: b.reason } : {}) };
    // Gave up with nothing to say: its synthetic error line, next, says it (or the turn's end does).
    if (b.wentOn !== true && !b.reason) {
      if (!this.turn.refusalTold) this.turn.refused = { ...this.turn.refused, ...more };
      return;
    }
    this.refusal(this.turn, b.wentOn === true ? 'wentOn' : 'stopped', more);
  }

  // ---------- pieces ----------

  private pendingFor(msgId: string): Pending {
    this.pending ??= { msgId, thinking: [], text: [], ts: this.ts, ...(this.model ? { model: this.model } : {}) };
    return this.pending;
  }

  /** The buffered message closes: one reasoning item, and the turn's text so far. */
  private flush(): void {
    const p = this.pending;
    this.pending = undefined;
    if (!p || !this.turn) return;
    if (p.thinking.length && p.thinkingKey) {
      const said = p.thinking.join('\n\n');
      const shown = said.trim() ? preview(said.trim(), THINKING_PREVIEW) : undefined;
      const item: ItemSummary = {
        itemId: p.thinkingKey,
        type: 'reasoning',
        title: oneLine(said, 120) || 'thinking',
        status: 'completed',
        ...(shown ? { result: { preview: shown.preview, truncated: shown.truncated, isError: false } } : {}),
        ...(shown?.truncated ? { full: { text: Buffer.byteLength(said.trim(), 'utf8') } } : {}),
      };
      this.emit(withReplyModel({ t: 'item.completed', item }, p.model), p.thinkingKey);
    }
    if (p.text.length) {
      const t = p.text.join('\n\n');
      this.turn.lastWords = this.turn.lastWords ? `${this.turn.lastWords}\n\n${t}` : t;
      this.emit(withReplyModel({ t: 'text.snapshot', text: this.turn.lastWords, final: false }, p.model));
    }
  }

  private toolStarted(b: Line): void {
    const id = taskItemId(String(b.id));
    const name = String(b.name);
    const tool = mcpTool(name);
    const summary = inputSummary(name, b.input);
    const detail = itemDetail(name, b.input, undefined, this.o.cwd, false) ?? claudeSubagentDetail(name, b.input);
    const full = claudeFullSizes(name, b.input, summary);
    const item: ItemSummary = {
      itemId: id,
      type: itemType(name),
      title: itemTitle(name, b.input),
      status: 'running',
      ...(summary ? { inputSummary: summary } : {}),
      ...(tool ? { tool } : {}),
      ...(detail ? { detail } : {}),
      ...(full ? { full } : {}),
      ...(this.model ? { model: this.model } : {}),
    };
    this.tools.set(id, { item, name, input: b.input });
    this.emit({ t: 'item.started', item }, id);
    const steps = planSteps(name, b.input);
    if (steps) this.emit({ t: 'plan.updated', steps });
  }

  private result(b: Line, v: Line, single = false): void {
    this.results += 1;
    if (!this.turn) return;
    const id = taskItemId(String(b.tool_use_id));
    const known = this.tools.get(id);
    this.tools.delete(id);
    const isError = b.is_error === true;
    const resultMedia = textOf(b.content, 'tool').media;
    // A `Read` of an image file references that image by path (never bytes).
    if (!isError && known?.name === 'Read' && known.input && typeof (known.input as Line).file_path === 'string') {
      const fp = String((known.input as Line).file_path);
      if (IMAGE_EXTS.has(extname(fp).toLowerCase()) && !resultMedia.some((m) => m.path === fp)) resultMedia.push({ kind: 'image', path: fp, source: 'read' });
    }
    let text = resultPreviewText(known?.name ?? '', known?.input, b.content, v.toolUseResult, isError, this.o.cwd);
    if (!text && known?.item.type === 'subagent' && v.toolUseResult && typeof v.toolUseResult === 'object') {
      const r = v.toolUseResult as Line;
      const body = textOf(r.content, 'tool').text;
      if (body) text = body;
      else {
        const parts = [typeof r.agentId === 'string' ? `agent ${r.agentId}` : '', typeof r.status === 'string' ? r.status : ''].filter(Boolean);
        if (parts.length) text = parts.join(' · ');
      }
    }
    const p = preview(text, this.o.previewChars ?? 400);
    const execution = claudeExecution(known?.name ?? '', v.toolUseResult, isError);
    const detail =
      itemDetail(known?.name ?? '', known?.input, v.toolUseResult, this.o.cwd, !isError) ??
      claudeSubagentDetail(known?.name ?? '', known?.input, v.toolUseResult, text, isError);
    const full = claudeFullSizes(known?.name ?? '', known?.input, known?.item.inputSummary, { text, cut: p.truncated });
    // Claude Code's side blocked the call (a deny rule, its safety check, auto mode, a hook, the sandbox): it never ran.
    const raw = textOf(b.content, 'tool').text ?? (typeof v.toolUseResult === 'string' ? v.toolUseResult : '');
    const block = isError ? claudeToolBlock({ text: raw, isError, ...(single ? { denialKind: v.toolDenialKind, decision: v.permissionDecision } : {}) }) : undefined;
    const item: ItemSummary = {
      ...(known?.item ?? { itemId: id, type: 'tool', title: 'tool' }),
      status: isError ? (block && block.by !== 'sandbox' ? 'declined' : 'failed') : 'completed',
      result: { preview: p.preview, truncated: p.truncated, isError },
      ...(execution ? { execution } : {}),
      ...(resultMedia.length ? { media: resultMedia } : {}),
      ...(detail ? { detail } : {}),
      ...(full ? { full } : {}),
    };
    this.emit({ t: 'item.completed', item }, id);
    if (block) this.emit(blockedNotice({ ...block, what: 'tool', itemId: id, title: item.title }), id);
    if ((execution?.background || (detail?.kind === 'subagent' && detail.background)) && !isError) this.rememberSubagent(id, item);
    if (!isError && (known?.name === 'TaskStop' || known?.name === 'KillShell')) {
      this.backgroundStopped(known.input, v.toolUseResult, text);
    }
    if (!isError && known?.name === 'AskUserQuestion') {
      this.emitClaudeQuestionAnswer(id, known.input, b.content, v.toolUseResult);
    }
    if (!isError && known && item.type === 'file_change') {
      const change = fileChangeCounts(known.name, known.input, v.toolUseResult);
      if (change && (change.added !== undefined || change.removed !== undefined)) {
        const diff = (this.turn.diff ??= new Map<string, { added: number; removed: number }>());
        const path = displayPath(change.path, this.o.cwd);
        const added = change.added ?? 0;
        const removed = change.removed ?? 0;
        const was = diff.get(path);
        diff.set(path, { added: (was?.added ?? 0) + added, removed: (was?.removed ?? 0) + removed });
        if (!was || added || removed) {
          this.emit({ t: 'diff.updated', files: [...diff].slice(0, 500).map(([fp, c]) => ({ path: fp, ...c })) });
        }
      }
    }
  }

  private emitClaudeQuestionAnswer(toolId: string, input: unknown, rawContent: unknown, toolUseResult: unknown): void {
    const resObj = toolUseResult && typeof toolUseResult === 'object' && !Array.isArray(toolUseResult) ? (toolUseResult as Record<string, unknown>) : undefined;
    const inObj = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
    const rawQs =
      Array.isArray(resObj?.questions) && (resObj!.questions as Line[]).length > 0
        ? (resObj!.questions as Line[])
        : Array.isArray(inObj?.questions)
          ? (inObj!.questions as Line[])
          : [];
    const ansMap = new Map<string, string | string[]>();
    if (resObj?.answers && typeof resObj.answers === 'object' && !Array.isArray(resObj.answers)) {
      for (const [k, val] of Object.entries(resObj.answers as Record<string, unknown>)) {
        if (typeof val === 'string' && val.trim()) ansMap.set(k.trim(), val.trim());
        else if (Array.isArray(val)) {
          const arr = val.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
          if (arr.length) ansMap.set(k.trim(), arr);
        }
      }
    }
    if (ansMap.size === 0) {
      const contentText = textOf(rawContent, 'tool').text ?? '';
      const pairRe = /"((?:[^"\\]|\\.)+)"\s*=\s*"((?:[^"\\]|\\.)+)"/g;
      let m: RegExpExecArray | null;
      while ((m = pairRe.exec(contentText)) !== null) {
        const unesc = (s: string) => s.replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
        const q = unesc(m[1]!);
        const a = unesc(m[2]!);
        if (q && a) ansMap.set(q, a);
      }
    }
    if (ansMap.size === 0) return;
    const questions: RequestQuestion[] = [];
    const answers: Record<string, string | string[]> = {};
    if (rawQs.length > 0) {
      rawQs.forEach((q, i) => {
        const qText = typeof q?.question === 'string' ? q.question.trim() : '';
        if (!qText) return;
        const ans = ansMap.get(qText) ?? ansMap.get(String(i));
        if (ans === undefined) return;
        const qid = `q${i}`;
        const header = typeof q.header === 'string' && q.header.trim() ? q.header.trim().slice(0, 200) : undefined;
        const options = Array.isArray(q.options)
          ? (q.options as Line[])
              .filter((o) => o && typeof o.label === 'string' && o.label.trim())
              .map((o) => ({ label: String(o.label).trim(), ...(typeof o.description === 'string' && o.description.trim() ? { description: o.description.trim() } : {}) }))
          : undefined;
        questions.push({
          id: qid,
          text: qText,
          ...(header ? { header } : {}),
          ...(options?.length ? { options } : {}),
          ...(q.multiSelect === true ? { multiSelect: true } : {}),
        });
        answers[qid] = ans;
      });
    }
    if (questions.length === 0) {
      let i = 0;
      for (const [qText, ans] of ansMap) {
        const qid = `q${i++}`;
        questions.push({ id: qid, text: qText });
        answers[qid] = ans;
      }
    }
    if (!questions.length) return;
    const requestId = `q:${this.o.fileKey}:${toolId}`;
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

  private compaction(
    v: Line,
    boundary: boolean,
    extra?: { summary?: string; summaryTruncated?: true; summaryChars?: number; compactedTurns?: number },
  ): void {
    this.flush();
    this.compacted = boundary;
    const rawMeta = (v.compactMetadata && typeof v.compactMetadata === 'object' ? v.compactMetadata : v.compact_metadata && typeof v.compact_metadata === 'object' ? v.compact_metadata : undefined) as Line | undefined;
    const nonNeg = (x: unknown): number | undefined => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.floor(x) : undefined);
    const trigger = rawMeta?.trigger === 'auto' || rawMeta?.trigger === 'manual' ? rawMeta.trigger : undefined;
    const preTokens = nonNeg(rawMeta?.preTokens ?? rawMeta?.pre_tokens);
    const postTokens = nonNeg(rawMeta?.postTokens ?? rawMeta?.post_tokens);
    const durationMs = nonNeg(rawMeta?.durationMs ?? rawMeta?.duration_ms);
    const summaryChars = extra?.summaryChars && extra.summaryChars > 0 ? extra.summaryChars : nonNeg(rawMeta?.summaryChars ?? rawMeta?.summary_chars);
    const compactedTurns = extra?.compactedTurns !== undefined && extra.compactedTurns >= 0 ? extra.compactedTurns : undefined;
    const compactionId = typeof v.uuid === 'string' && v.uuid ? `compaction:${v.uuid}` : `compaction:${this.o.fileKey}:${this.ts}`;
    const itemId = `compaction:${v.uuid}:0`;
    this.lastCompaction = boundary
      ? {
          compactionId,
          ...(trigger ? { trigger } : {}),
          ...(preTokens !== undefined ? { preTokens } : {}),
          ...(postTokens !== undefined ? { postTokens } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        }
      : undefined;
    this.emit({
      t: 'session.compacted',
      scope: 'context',
      status: 'completed',
      compactionId,
      ...(trigger ? { trigger } : {}),
      ...(preTokens !== undefined ? { preTokens } : {}),
      ...(postTokens !== undefined ? { postTokens } : {}),
      ...(extra?.summary !== undefined ? { summary: extra.summary } : {}),
      ...(extra?.summaryTruncated ? { summaryTruncated: true } : {}),
      ...(summaryChars !== undefined ? { summaryChars } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(compactedTurns !== undefined ? { compactedTurns } : {}),
    });
    this.emit({ t: 'item.completed', item: { itemId, type: 'compaction', title: 'compacted the conversation', status: 'completed' } }, itemId);
    this.emit({ t: 'notice', code: 'compacting', message: 'the conversation was compacted' }, itemId);
  }

  private open(v: Line, initiator: 'foreign' | 'harness', base: string | undefined): void {
    if (this.turn) this.complete('completed');
    else this.flush();
    const turnId = base !== undefined ? `o:${base}` : `o:${this.o.fileKey}:${v.uuid}`;
    this.turn = { turnId, usage: new Map() };
    this.emit({ t: 'turn.started', turnId, inputIds: [], replyRoute: null, initiator });
    if (typeof v.permissionMode === 'string') this.mode = v.permissionMode;
    if (this.mode !== undefined) {
      this.emit({ t: 'permission.mode', mode: this.mode, previous: this.reported ?? '', model: this.model, trigger: 'terminal' });
      this.reported = this.mode;
    }
  }

  /** A mode line: within a turn a tightening is reported now; a loosening shows at the next turn's start. */
  private setMode(mode: string): void {
    this.mode = mode;
    if (!this.turn || this.reported === undefined) return;
    const now = MODE_RANK[mode];
    const was = MODE_RANK[this.reported];
    if (now !== undefined && was !== undefined && now < was) {
      this.emit({ t: 'permission.mode', mode, previous: this.reported, model: this.model, trigger: 'terminal' });
      this.reported = mode;
    }
  }

  private complete(status: 'completed' | 'interrupted' | 'failed' | 'ambiguous', error?: { code: string; retryable: boolean; message?: string }, durationMs?: number): void {
    const t = this.turn;
    if (!t) return;
    this.flush();
    for (const [id, open] of this.tools) this.emit({ t: 'item.completed', item: { ...open.item, status: 'skipped' } }, id);
    this.tools.clear();
    if (t.lastWords && status !== 'ambiguous') this.emit({ t: 'text.snapshot', text: t.lastWords, final: true });
    const usage = sumUsage(t.usage);
    const whole = usage || durationMs !== undefined ? { ...(usage ? { usage } : {}), ...(durationMs !== undefined ? { durationMs } : {}) } : undefined;
    const context = t.lastContext;
    if (whole || context) this.emit({ t: 'usage', usage: whole ?? {}, ...(context ? { context } : {}) });
    if (status === 'completed' && t.apiError) (status = 'failed'), (error = { code: t.refusalError ? 'refusal' : 'api_error', retryable: false, message: t.apiError });
    // Its last message was refused and nothing came after it.
    else if (status === 'completed' && t.lastStop === 'refusal') (status = 'failed'), (error = { code: 'refusal', retryable: false });
    if (t.refused) this.refusal(t, 'stopped');
    const end = observedEnd(status, t.lastStop);
    this.emit({ t: 'turn.completed', turnId: t.turnId, status, ...(whole ? { usage: whole } : {}), ...(error ? { error } : {}), ...(end ? { end } : {}) });
    this.turn = undefined;
  }

  private emit(said: Body, itemId?: string): void {
    // What the agent wrote names the model that wrote it (the latest assistant line's, unless it says its own).
    const body = withReplyModel(said, this.model);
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

/** The turn's tokens: each message's last usage, summed over its distinct `message.id`s (numbers only). */
function sumUsage(per: Map<string, Record<string, unknown>>): Record<string, number> | undefined {
  if (!per.size) return undefined;
  const sum: Record<string, number> = {};
  for (const u of per.values()) for (const [k, n] of Object.entries(u)) if (typeof n === 'number') sum[k] = (sum[k] ?? 0) + n;
  return sum;
}

/** Single-message context window occupancy from a Claude assistant `message.usage`: `input + cache_creation + cache_read`. */
function claudeContextUsed(u: Record<string, unknown>): number | undefined {
  let found = false;
  let total = 0;
  for (const k of ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'] as const) {
    const v = u[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      total += v;
      found = true;
    }
  }
  return found ? Math.round(total) : undefined;
}

/**
 * What makes an event the same one when a turn is read again (ids are deterministic, §4.7): a
 * rewritten transcript is read again from its last turn's start, by the CLI's `--follow` and by an
 * adopted session alike.
 */
export function onceKey(e: HarnessEvent): string | undefined {
  const b = e.body;
  const turn = e.turnId ?? '';
  switch (b.t) {
    case 'turn.started':
    case 'turn.completed':
      return `${b.t}:${b.turnId}`;
    case 'item.started':
    case 'item.completed': {
      const run = b.item.execution?.run ?? (b.item.detail as { run?: string } | undefined)?.run;
      return `${b.t}:${b.item.itemId}${run && run !== 'running' ? `:${run}` : ''}`;
    }
    case 'text.snapshot':
      // Interim snapshots are per assistant message (not cumulative across tool calls): hash the text so equal-length messages do not collide.
      return `${b.t}:${turn}:${b.final ? 'final' : createHash('sha256').update(b.text).digest('hex').slice(0, 16)}`;
    case 'usage':
      return `${b.t}:${turn}`;
    case 'permission.mode':
      // At a turn's start and at each tightening within it: one mode once per turn.
      return `${b.t}:${turn}:${b.mode}`;
    case 'plan.updated':
      return `${b.t}:${turn}:${JSON.stringify(b.steps)}`;
    case 'session.compacted': {
      const sig = createHash('sha256')
        .update(
          JSON.stringify([
            b.status,
            b.trigger ?? '',
            b.preTokens ?? null,
            b.postTokens ?? null,
            b.summaryChars ?? null,
            b.summaryTruncated ?? false,
            b.summary !== undefined,
            b.durationMs ?? null,
            b.compactedTurns ?? null,
            b.error ?? '',
          ]),
        )
        .digest('hex')
        .slice(0, 12);
      return `${b.t}:${b.compactionId ?? `${turn}:${e.ts}`}:${b.status}:${sig}`;
    }
    case 'diff.updated':
      return `${b.t}:${turn}:${JSON.stringify(b.files)}`;
    case 'request.opened':
    case 'request.resolved':
      return `${b.t}:${b.requestId}`;
    case 'notice':
      return `${b.t}:${turn}:${b.code}:${e.itemId ?? e.ts}:${b.message}`;
    default:
      return undefined;
  }
}
