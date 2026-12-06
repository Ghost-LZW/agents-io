import type { Body, HarnessEvent, ItemMedia, ItemSummary } from '@agents-io/protocol';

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
  previewChars?: number;
  now?: () => number;
}

const TITLE_MAX = 200;
const FULL_PROMPT_MAX = 24_000;
const BROWSER_CTX = /<in-app-browser-context>[\s\S]*?<\/in-app-browser-context>/g;
const CODEX_STRIP_BLOCKS = /<(system-reminder|environment_context|permissions instructions|collaboration_mode|INSTRUCTIONS)>[\s\S]*?<\/\1>/gi;
const CODEX_NOISE_RE = /^(?:<turn_aborted>[\s\S]*<\/turn_aborted>|# AGENTS\.md instructions for\b[\s\S]*)$/i;
const CODEX_WAKE_RE = /^<(?:task-notification|subagent_notification)\b/i;
const SHELL_WRAP = /^\/(?:usr\/)?bin\/(?:zsh|bash|sh)\s+-[a-z]*c\s+([\s\S]+)$/;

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

function levelOf(b: Body): HarnessEvent['level'] {
  switch (b.t) {
    case 'item.started':
    case 'item.completed':
    case 'plan.updated':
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
      return 'commentary';
    default:
      return 'status';
  }
}

interface CodexTurn {
  turnId: string;
  initiator: 'foreign' | 'harness';
  /** Interim commentary text since the last tool item (never accumulated across tool calls). */
  interim?: string;
  lastWords?: string;
  finalEmitted: boolean;
  itemSeq: number;
}

function parseUserMessage(item: Line): { kind: 'user' | 'wake' | 'none'; title: string; fullText?: string; media: ItemMedia[] } {
  const texts: string[] = [];
  const rawTexts: string[] = [];
  const media: ItemMedia[] = [];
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
    }
  }
  const plain = texts.join('\n').trim();
  const rawJoined = rawTexts.join('\n').trim();
  if (!media.length && !plain && rawJoined) return { kind: 'none', title: '', media };
  if (!media.length && CODEX_WAKE_RE.test(plain)) {
    return { kind: 'wake', title: plain.toLowerCase().startsWith('<subagent_notification') ? 'a message from another agent' : 'a background task finished', media };
  }
  const imgTag = media.length ? `[${media.length} image${media.length > 1 ? 's' : ''}]` : '';
  const title = [oneLine(plain, TITLE_MAX), imgTag].filter(Boolean).join(' ') || '(empty)';
  const fullText = plain && plain !== title ? (plain.length > FULL_PROMPT_MAX ? plain.slice(0, FULL_PROMPT_MAX) : plain) : undefined;
  return { kind: 'user', title, ...(fullText ? { fullText } : {}), media };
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
  private turn: CodexTurn | undefined;
  private model = '';
  private compacted = false;
  private results = 0;
  private out: HarnessEvent[] = [];
  private ts = 0;
  private seq = 0;

  constructor(private readonly o: CodexParserOptions) {}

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

  /** Cross-turn state before where reading starts (a reopen). */
  prime(value: unknown): void {
    const v = value as Line | null;
    if (!v || typeof v !== 'object') return;
    if (v.type === 'turn_context' && typeof v.payload?.model === 'string' && v.payload.model) this.model = v.payload.model;
    else if (v.type === 'thread_settings_applied' && typeof v.payload?.model === 'string' && v.payload.model) this.model = v.payload.model;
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
    this.out = [];
    const v = value as Line | null;
    if (!v || typeof v !== 'object') return this.out;
    const ts = typeof v.timestamp === 'string' ? Date.parse(v.timestamp) : NaN;
    this.ts = Number.isFinite(ts) ? ts : (this.o.now ?? Date.now)();
    const ord = typeof v.ordinal === 'number' ? String(v.ordinal) : String(++this.seq);

    switch (v.type) {
      case 'turn_context':
      case 'thread_settings_applied':
        if (typeof v.payload?.model === 'string' && v.payload.model) this.model = v.payload.model;
        break;
      case 'compacted':
        if (!this.compacted) this.emitCompaction(`compaction:${this.o.fileKey}:${ord}`);
        this.compacted = false;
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
    switch (p.type) {
      case 'task_started': {
        if (this.turn) this.complete('completed');
        const rawTurn = typeof p.turn_id === 'string' && p.turn_id ? p.turn_id : `${this.o.fileKey}:${ord}`;
        const trigger = p.turn_attribution?.turn_trigger;
        const initiator: 'foreign' | 'harness' = trigger === undefined || trigger === null || trigger === 'user' ? 'foreign' : 'harness';
        const turnId = `o:${rawTurn}`;
        this.turn = { turnId, initiator, finalEmitted: false, itemSeq: 0 };
        this.emit({ t: 'turn.started', turnId, inputIds: [], replyRoute: null, initiator });
        return;
      }
      case 'item_completed':
        this.onItemCompleted(p.item as Line | undefined, ord);
        return;
      case 'task_complete': {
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
          this.complete('failed', { code: typeof err.code === 'string' ? err.code : 'turn_error', retryable: false, message: oneLine(msg, 300) }, durationMs);
        } else {
          this.complete('completed', undefined, durationMs);
        }
        return;
      }
      case 'turn_aborted': {
        if (!this.turn) return;
        this.complete('interrupted');
        return;
      }
      case 'token_count': {
        const info = p.info?.last_token_usage ?? p.info?.total_token_usage;
        if (info && typeof info === 'object') {
          const usage: Record<string, number> = {};
          for (const [k, n] of Object.entries(info as Record<string, unknown>)) if (typeof n === 'number') usage[k] = n;
          if (Object.keys(usage).length) this.emit({ t: 'usage', usage });
        }
        return;
      }
      default:
        return;
    }
  }

  private ensureTurn(ord: string, initiator: 'foreign' | 'harness'): CodexTurn {
    if (!this.turn) {
      const turnId = `o:${this.o.fileKey}:${ord}`;
      this.turn = { turnId, initiator, finalEmitted: false, itemSeq: 0 };
      this.emit({ t: 'turn.started', turnId, inputIds: [], replyRoute: null, initiator });
    }
    return this.turn;
  }

  private onItemCompleted(item: Line | undefined, ord: string): void {
    if (!item || typeof item !== 'object' || typeof item.type !== 'string') return;
    const maxPreview = this.o.previewChars ?? 400;
    const nextSeq = this.turn ? ++this.turn.itemSeq : ++this.seq;
    const itemId = typeof item.id === 'string' && item.id ? item.id : `cx:${this.o.fileKey}:${ord}:${nextSeq}`;

    switch (item.type) {
      case 'UserMessage': {
        const u = parseUserMessage(item);
        if (u.kind === 'none') return;
        const turn = this.ensureTurn(ord, u.kind === 'wake' ? 'harness' : 'foreign');
        if (u.kind === 'wake' || turn.initiator === 'harness') {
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
              ...(u.media.length ? { media: u.media } : {}),
            },
          },
          id,
        );
        return;
      }
      case 'AgentMessage': {
        const turn = this.ensureTurn(ord, 'harness');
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
        this.ensureTurn(ord, 'harness');
        const parts = Array.isArray(item.summary_text) ? (item.summary_text as unknown[]).filter((s): s is string => typeof s === 'string') : [];
        const said = parts.join('\n\n') || (typeof item.text === 'string' ? item.text : '');
        const summary: ItemSummary = { itemId, type: 'reasoning', title: oneLine(said, 120) || 'thinking', status: 'completed' };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        return;
      }
      case 'CommandExecution': {
        this.ensureTurn(ord, 'harness').interim = undefined;
        this.results += 1;
        const rawCmd = typeof item.command === 'string' ? item.command : Array.isArray(item.command) ? item.command.join(' ') : '';
        const cmd = stripShellWrapper(rawCmd);
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
        const isError = item.status === 'failed' || (exitCode !== undefined && exitCode !== 0);
        const out = typeof item.aggregated_output === 'string' ? item.aggregated_output : typeof item.formatted_output === 'string' ? item.formatted_output : '';
        const p = clipPreview(out, maxPreview);
        const summary: ItemSummary = {
          itemId,
          type: 'command',
          title: cmd ? `Bash: ${oneLine(cmd, 80)}` : 'Bash',
          status: isError ? 'failed' : 'completed',
          ...(cmd ? { inputSummary: oneLine(cmd, 120) } : {}),
          result: { preview: p.preview, truncated: p.truncated, isError },
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        return;
      }
      case 'FileChange': {
        this.ensureTurn(ord, 'harness').interim = undefined;
        this.results += 1;
        const changes = Array.isArray(item.changes) ? (item.changes as Line[]) : [];
        const paths = changes.map((c) => (typeof c?.path === 'string' ? c.path : '')).filter(Boolean);
        const label = paths.length ? oneLine(paths.join(', '), 80) : typeof item.path === 'string' ? oneLine(item.path, 80) : 'files';
        const isError = item.status === 'failed';
        const diff = changes.map((c) => (typeof c?.diff === 'string' ? c.diff : '')).filter(Boolean).join('\n');
        const p = clipPreview(diff || `${changes.length || 1} file change(s)`, maxPreview);
        const summary: ItemSummary = {
          itemId,
          type: 'file_change',
          title: `Edit: ${label}`,
          status: isError ? 'failed' : 'completed',
          ...(paths.length ? { inputSummary: oneLine(paths.join(', '), 120) } : {}),
          result: { preview: p.preview, truncated: p.truncated, isError },
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        return;
      }
      case 'McpToolCall': {
        this.ensureTurn(ord, 'harness').interim = undefined;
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
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        return;
      }
      case 'ImageView': {
        this.ensureTurn(ord, 'harness').interim = undefined;
        this.results += 1;
        const path = typeof item.path === 'string' ? item.path : typeof item.file_path === 'string' ? item.file_path : undefined;
        const summary: ItemSummary = {
          itemId,
          type: 'tool',
          title: path ? `Read: ${oneLine(path, 80)}` : 'Read image',
          status: 'completed',
          ...(path ? { inputSummary: oneLine(path, 120), media: [{ kind: 'image', path, source: 'read' }] } : {}),
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        return;
      }
      case 'SubAgentActivity':
      case 'CollabAgentToolCall': {
        this.ensureTurn(ord, 'harness').interim = undefined;
        this.results += 1;
        const isError = item.status === 'failed';
        const agentPath = typeof item.agent_path === 'string' ? item.agent_path : '';
        const tool = typeof item.tool === 'string' ? item.tool : '';
        const prompt = typeof item.prompt === 'string' ? item.prompt : '';
        const shortName = agentPath ? agentPath.split('/').pop()! : tool || 'subagent';
        const ev = typeof item.event === 'string' ? item.event : prompt || tool || 'activity';
        const title = tool && prompt && !agentPath ? `${oneLine(tool, 40)}: ${oneLine(prompt, 80)}` : `subagent(${oneLine(shortName, 40)}): ${oneLine(ev, 80)}`;
        const resultText = typeof item.result === 'string' ? item.result : typeof item.error === 'string' ? item.error : '';
        const p = resultText ? clipPreview(resultText, maxPreview) : undefined;
        const summary: ItemSummary = {
          itemId,
          type: 'subagent',
          title,
          status: isError ? 'failed' : 'completed',
          ...(typeof item.agent_thread_id === 'string' ? { inputSummary: item.agent_thread_id } : prompt ? { inputSummary: oneLine(prompt, 120) } : {}),
          ...(p ? { result: { preview: p.preview, truncated: p.truncated, isError } } : {}),
        };
        this.emit({ t: 'item.completed', item: summary }, itemId);
        return;
      }
      case 'Extension': {
        this.ensureTurn(ord, 'harness').interim = undefined;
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
        this.compacted = true;
        this.emitCompaction(itemId);
        return;
      }
      default:
        return;
    }
  }

  private emitCompaction(itemId: string): void {
    this.emit({ t: 'item.completed', item: { itemId, type: 'compaction', title: 'compacted the conversation', status: 'completed' } }, itemId);
    this.emit({ t: 'notice', code: 'compacting', message: 'the conversation was compacted' });
  }

  private complete(status: 'completed' | 'interrupted' | 'failed' | 'ambiguous', error?: { code: string; retryable: boolean; message?: string }, durationMs?: number): void {
    const t = this.turn;
    if (!t) return;
    if (t.lastWords && !t.finalEmitted && status !== 'ambiguous') {
      this.emit({ t: 'text.snapshot', text: t.lastWords, final: true });
      t.finalEmitted = true;
    }
    const whole = durationMs !== undefined ? { durationMs } : undefined;
    this.emit({ t: 'turn.completed', turnId: t.turnId, status, ...(whole ? { usage: whole } : {}), ...(error ? { error } : {}) });
    this.turn = undefined;
  }

  private emit(body: Body, itemId?: string): void {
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
