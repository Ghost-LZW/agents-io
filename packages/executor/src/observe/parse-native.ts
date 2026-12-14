import type { PaneForm } from './pane-forms.js';
import { inlineAgentDetail, withReplyModel, type Body, type HarnessEvent, type ItemSummary } from '@agents-io/protocol';
import { geminiForm } from './gemini-forms.js';
import { formOf } from './opencode-forms.js';
import { observedEnd } from './end.js';
import { digest, fileTool, nativeInput, nativeItemId, nativePath, stringOf, type NativeRecord } from './native-records.js';
import type { ClaudeInputLine } from './parse-claude.js';

export function nativeInputLine(row: unknown): ClaudeInputLine | undefined {
  const r = row as NativeRecord;
  if (r?.k === 'user' && !r.source && r.text) return { k: 'prompt', text: r.text };
}
const clip = (text: string, max = 8192) => (text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, ''));
const one = (s: string) => clip(clip(s, 8192).trim().replace(/\s+/g, ' '), 200);
function clipDetail(text: string) {
  const shown = clip(text);
  return { text: shown, ...(shown.length < text.length ? { cut: true as const, bytes: Buffer.byteLength(text) } : {}) };
}
function fullSizes(input: string, result: string | undefined, previous?: ItemSummary['full'], max = 8192) {
  const sizes = { ...previous };
  if (input) {
    if (input.length > max) sizes.input = Buffer.byteLength(input);
    else delete sizes.input;
  }
  if (result !== undefined) {
    if (result.length > max) sizes.result = Buffer.byteLength(result);
    else delete sizes.result;
  }
  return sizes.input !== undefined || sizes.result !== undefined ? { full: sizes } : {};
}

function summary(r: NativeRecord, itemId: string, previous?: ItemSummary): ItemSummary {
  const job = r.k === 'job';
  const name = r.name || previous?.title || 'tool';
  const v = r.input ?? {};
  const sub = !!r.agent || /^(?:agent|task|subagent|workflow|delegate|invoke_agent|spawn_agent|useSubagent|invoke_subagent)$/i.test(name);
  const shell = /^(?:run_shell_command|execute|execute_bash|shell|bash|terminal|exec_command|powershell|command|run_terminal_cmd|launch-process)$/i.test(name);
  const edit = fileTool(name);
  const read = /^(?:read|read_file|view|list|list_directory|glob|grep|search|ls|rg)$/i.test(name);
  const file = clip(nativePath(v), 1024);
  const what = nativeInput(v);
  const type = previous?.type ?? (sub ? 'subagent' : shell ? 'command' : edit ? 'file_change' : /^web_?search$/i.test(name) ? 'web_search' : 'tool');
  const run = r.status === 'interrupted' ? 'killed' : (r.status ?? 'running');
  const item: ItemSummary = {
    ...previous,
    type,
    itemId,
    title: previous?.title || one(stringOf(v.description) || what || name),
    status: r.declined
      ? 'declined'
      : run === 'failed' || (r.exit !== undefined && r.exit !== 0)
        ? 'failed'
        : run === 'killed'
          ? 'skipped'
          : run === 'running' && !job
            ? 'running'
            : 'completed',
    ...(what ? { inputSummary: clip(what) } : {}),
    ...fullSizes(what, r.text, previous?.full),
    ...(r.text ? { result: { preview: clip(r.text), truncated: r.text.length > 8192, isError: run === 'failed' } } : {}),
  };
  if (type === 'subagent') {
    const detail =
      previous?.detail?.kind === 'subagent'
        ? previous.detail
        : inlineAgentDetail(v.agent_name ? { ...v, agentType: v.agent_name } : v, /^workflow$/i.test(name));
    item.detail = {
      ...detail,
      kind: 'subagent',
      ...(r.agent ? { agentId: r.agent } : {}),
      ...(job ? { run, background: true } : name === 'invoke_agent' ? { run } : {}),
      ...(typeof v.prompt === 'string' ? { prompt: clipDetail(v.prompt) } : {}),
      ...(r.text ? { report: clipDetail(r.text) } : {}),
    };
  } else if (type === 'command') {
    if (job || r.exit !== undefined)
      item.execution = {
        ...(job ? { background: true, run, jobId: (r.job ?? r.call!).slice(0, 128) } : {}),
        ...(r.exit !== undefined ? { exitCode: r.exit } : {}),
      };
  } else if (edit && file) {
    item.detail = { kind: 'file', files: [{ path: file, op: /^delete/i.test(name) ? 'delete' : /^create/i.test(name) ? 'create' : 'edit' }] };
  } else if (read) {
    item.detail = {
      kind: 'read',
      files: [{ ...(file ? { path: file } : {}), op: /^(grep|glob|search|rg)$/i.test(name) ? 'search' : /^(list|ls)/i.test(name) ? 'list' : 'read' }],
    };
  }
  return item;
}

/** Only a main prompt opens a user turn. A child, background completion, status row
 * or tool update must not become a new prompt even after the parent went idle. */
export class NativeParser {
  turnId: string | undefined;
  modelId: string | undefined;
  toolResults = 0;
  form?: PaneForm;
  private waitsForIdle = false;
  private closed?: string;
  private ts = 0;
  private answer?: { id: string; text: string };
  private tools = new Map<string, ItemSummary>();
  private taskTurns = new Map<string, string>();
  private counts = new Map<string, Record<string, number>>();
  private out: HarnessEvent[] = [];
  constructor(private fileKey: string) {}
  get turnOpen() {
    return !!this.turnId;
  }

  private emit(body: Body, itemId?: string, parentItemId?: string, turnId = this.turnId) {
    const item = body.t === 'item.completed' || body.t === 'item.started';
    this.out.push({
      ts: this.ts,
      ...(turnId ? { turnId } : {}),
      ...(itemId ? { itemId } : {}),
      ...(parentItemId ? { parentItemId } : {}),
      level: item || body.t === 'usage' ? 'detail' : 'primary',
      audience: body.t === 'text.snapshot' ? 'answer' : item ? 'commentary' : 'status',
      durability: 'durable',
      body: withReplyModel(body, this.modelId),
    });
  }
  private id(call: string) {
    return 'n:' + this.fileKey + ':' + digest(':' + call);
  }
  private start(row: NativeRecord) {
    if (this.turnOpen) this.complete('completed');
    this.turnId = 'o:' + this.fileKey + ':' + digest(row.key);
    this.emit({ t: 'turn.started', turnId: this.turnId, inputIds: [], replyRoute: null, initiator: row.k === 'wake' ? 'harness' : 'foreign' });
  }
  private complete(status: 'completed' | 'failed' | 'interrupted' | 'ambiguous', error?: string, stop?: string) {
    if (!this.turnId) return;
    for (const [itemId, item] of this.tools) this.emit({ t: 'item.completed', item: { ...item, status: 'skipped' } }, itemId);
    this.tools.clear();
    this.form = undefined;
    if (this.answer && status !== 'ambiguous') this.emit({ t: 'text.snapshot', text: this.answer.text, final: true }, this.answer.id);
    this.answer = undefined;
    const usage: Record<string, number> = {};
    for (const entry of this.counts.values()) for (const [key, n] of Object.entries(entry)) usage[key] = (usage[key] ?? 0) + n;
    this.counts.clear();
    const measured = Object.keys(usage).length > 0;
    if (measured) this.emit({ t: 'usage', usage });
    const end = observedEnd(status, stop === 'length' ? 'max_tokens' : stop);
    this.emit({
      t: 'turn.completed',
      turnId: this.turnId,
      status,
      ...(end ? { end } : {}),
      ...(measured ? { usage } : {}),
      ...(error ? { error: { code: 'provider_error', message: error.slice(0, 4096), retryable: false } } : {}),
    });
    this.closed = this.turnId;
    this.turnId = undefined;
  }
  line(value: unknown) {
    this.out = [];
    const r = value as NativeRecord;
    this.ts = r.ts || Date.now();
    const id = nativeItemId(this.fileKey, r);
    const parent = r.source ? this.id(r.source) : undefined;
    if (r.model) this.modelId = r.model;
    if (r.usage && this.turnOpen && !parent) this.counts.set(r.key, r.usage);
    if (r.k === 'wake' && !this.turnOpen) {
      this.start(r);
      this.waitsForIdle = true;
    }
    if (r.k === 'user' && !parent && !(this.turnOpen && r.untilIdle)) {
      this.start(r);
      this.waitsForIdle = r.untilIdle === true;
    }
    if ((r.k === 'user' || (r.k === 'text' && parent)) && r.text) {
      const text = clip(r.text, 256 * 1024);
      const item: ItemSummary = {
        itemId: id,
        type: r.k === 'user' ? 'user_message' : 'agent_message',
        status: 'completed',
        title: one(text),
        ...fullSizes(r.k === 'user' ? r.text : '', r.k === 'text' ? r.text : undefined, undefined, 256 * 1024),
        ...(r.k === 'user' ? { inputSummary: text } : { result: { preview: text, truncated: text.length < r.text.length, isError: false } }),
      };
      this.emit({ t: 'item.completed', item }, id, parent, parent ? (this.taskTurns.get(parent) ?? this.turnId ?? this.closed) : this.turnId);
    } else if (r.k === 'text' && this.turnOpen && r.text) {
      const shown = clip(r.text, 512 * 1024);
      const text = shown.length === r.text.length ? shown : shown + '\n<truncated ' + Buffer.byteLength(r.text.slice(shown.length)) + ' bytes>';
      this.answer = { id, text };
      this.emit({ t: 'text.snapshot', text, final: false }, id);
    } else if (r.k === 'job' || r.k === 'tool') {
      const item = summary(r, id, this.tools.get(id));
      if (!parent && (r.name === 'question' || r.name === 'ask_user') && r.call) {
        if (r.status === 'running') this.form = (r.name === 'ask_user' ? geminiForm : formOf)(r.call, r.input?.questions);
        else if (this.form?.id === r.call) this.form = undefined;
      }
      const running = item.status === 'running';
      if (running && !parent) this.tools.set(id, item);
      else if (!running) {
        this.tools.delete(id);
        this.toolResults++;
      }
      const turn = this.taskTurns.get(parent ?? id) ?? this.turnId ?? this.closed;
      if ((r.k === 'job' || item.type === 'subagent') && turn) this.taskTurns.set(id, turn);
      if (this.taskTurns.size > 256) this.taskTurns.delete(this.taskTurns.keys().next().value!);
      if (!parent && r.k === 'tool') this.answer = undefined;
      this.emit({ t: running ? 'item.started' : 'item.completed', item }, id, parent, turn);
    } else if (r.k === 'finish') {
      this.complete(r.status === 'failed' || r.status === 'interrupted' ? r.status : 'completed', r.text, r.stop);
    }
    return this.out;
  }
  prime(value: unknown) {
    this.line(value);
  }
  plan() {
    return [];
  }
  idle() {
    this.out = [];
    if (!this.waitsForIdle && this.answer && !this.tools.size) this.complete('completed');
    return this.out;
  }
  end() {
    this.out = [];
    this.complete(this.answer && !this.tools.size ? 'completed' : 'ambiguous');
    return this.out;
  }
}
