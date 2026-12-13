import { inlineAgentDetail, withReplyModel, type Body, type HarnessEvent, type ItemSummary } from '@agents-io/protocol';
import { formOf, type OpenCodeForm } from './opencode-forms.js';
import { observedEnd } from './end.js';
import { digest, stringOf, type NativeRecord } from './native-records.js';
import type { ClaudeInputLine } from './parse-claude.js';

export function nativeInputLine(row: unknown): ClaudeInputLine | undefined {
  const r = row as NativeRecord;
  if (r?.k === 'user' && !r.source && r.text) return { k: 'prompt', text: r.text };
}
const one = (s: string) => s.trim().replace(/\s+/g, ' ').slice(0, 200);
const uid = (r: NativeRecord) => digest((r.source ?? '') + ':' + (r.call ?? r.key));

function summary(r: NativeRecord, itemId: string, previous?: ItemSummary): ItemSummary {
  const job = r.k === 'job';
  const name = r.name || previous?.title || 'tool';
  const v = r.input ?? {};
  const sub = !!r.agent || /^(?:agent|task|subagent|workflow|delegate|spawn_agent)$/i.test(name);
  const shell = /^(?:run_shell_command|execute|shell|bash|terminal|exec_command|powershell|command|run_terminal_cmd)$/i.test(name);
  const edit = /^(?:edit|edit_file|write|write_file|apply_patch|str_replace|multiedit|replace|patch|create_file|delete_file)$/i.test(name);
  const read = /^(?:read|read_file|list|list_directory|glob|grep|search|ls|rg)$/i.test(name);
  const file = (stringOf(v.file_path) || stringOf(v.filePath) || stringOf(v.path) || stringOf(v.filename)).slice(0, 1024);
  const what = (stringOf(v.description) || stringOf(v.command) || file || stringOf(v.pattern) || stringOf(v.query)).trim();
  const type = previous?.type ?? (sub ? 'subagent' : shell ? 'command' : edit ? 'file_change' : /^web_?search$/i.test(name) ? 'web_search' : 'tool');
  const run = r.status === 'interrupted' ? 'killed' : (r.status ?? 'running');
  const item: ItemSummary = {
    ...previous,
    type,
    itemId,
    title: previous?.title || one(what || name),
    status: r.declined
      ? 'declined'
      : run === 'failed' || (r.exit !== undefined && r.exit !== 0)
        ? 'failed'
        : run === 'killed'
          ? 'skipped'
          : run === 'running' && !job
            ? 'running'
            : 'completed',
    ...(what ? { inputSummary: what.slice(0, 8192) } : {}),
    ...(r.text ? { result: { preview: r.text.slice(0, 8192), truncated: r.text.length > 8192, isError: run === 'failed' } } : {}),
  };
  if (type === 'subagent') {
    const detail = previous?.detail?.kind === 'subagent' ? previous.detail : inlineAgentDetail(v, /^workflow$/i.test(name));
    item.detail = {
      ...detail,
      kind: 'subagent',
      ...(r.agent ? { agentId: r.agent } : {}),
      ...(job ? { run, background: true } : {}),
      ...(typeof v.prompt === 'string' ? { prompt: { text: v.prompt.slice(0, 8192) } } : {}),
      ...(r.text ? { report: { text: r.text.slice(0, 8192) } } : {}),
    };
  } else if (type === 'command') {
    if (job || r.exit !== undefined)
      item.execution = {
        ...(job ? { background: true, run, jobId: (r.job ?? r.call!).slice(0, 128) } : {}),
        ...(r.exit !== undefined ? { exitCode: r.exit } : {}),
      };
  } else if (edit && file) {
    item.detail = { kind: 'file', files: [{ path: file, op: /^delete/i.test(name) ? 'delete' : 'edit' }] };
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
  form?: OpenCodeForm;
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
    const id = 'n:' + this.fileKey + ':' + uid(r);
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
      const text = r.text.slice(0, 256 * 1024);
      const item: ItemSummary = {
        itemId: id,
        type: r.k === 'user' ? 'user_message' : 'agent_message',
        status: 'completed',
        title: one(text),
        ...(r.k === 'user' ? { inputSummary: text } : { result: { preview: text, truncated: text.length < r.text.length, isError: false } }),
      };
      this.emit({ t: 'item.completed', item }, id, parent, parent ? (this.taskTurns.get(parent) ?? this.turnId ?? this.closed) : this.turnId);
    } else if (r.k === 'text' && this.turnOpen && r.text) {
      const text = r.text.slice(0, 512 * 1024);
      this.answer = { id, text };
      this.emit({ t: 'text.snapshot', text, final: false }, id);
    } else if (r.k === 'job' || r.k === 'tool') {
      const item = summary(r, id, this.tools.get(id));
      if (!parent && r.name === 'question' && r.call) {
        if (r.status === 'running') this.form = formOf(r.call, r.input?.questions);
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
