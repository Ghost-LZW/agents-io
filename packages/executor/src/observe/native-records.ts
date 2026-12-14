import { createHash } from 'node:crypto';
import { databasePath, dbSession, museFrames, museTime, parsed, validSession, when, withDb } from './native-history.js';
import type { NativeKind, SessionStore } from './native-kind.js';
import { documentMessages } from './native-documents.js';
import { journalMessages } from './native-sql.js';

type Row = Record<string, any>;
export type NativeRecord = {
  key: string;
  k: 'user' | 'text' | 'tool' | 'finish' | 'model' | 'usage' | 'job' | 'wake';
  ts: number;
  text?: string;
  model?: string;
  usage?: Record<string, number>;
  call?: string;
  name?: string;
  input?: Row;
  agent?: string;
  job?: string;
  /** Session-local process number supplied by Gemini. Not a job identity. */
  pid?: number;
  status?: 'running' | 'completed' | 'failed' | 'interrupted';
  exit?: number;
  declined?: true;
  stop?: string;
  source?: string;
  untilIdle?: true;
  /** A user steering envelope recorded by Gemini, distinct from an ordinary queued prompt. */
  steering?: true;
  /** A provider-recorded change, never a path to read from the workspace. */
  diff?: string;
};

export const digest = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);
export const stringOf = (s: unknown) => (typeof s === 'string' ? s : '');
export const objectOf = (v: unknown): Row => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {});
export const listOf = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((t) => t && typeof t === 'object') : []);
export const nativeItemId = (fileKey: string, r: Pick<NativeRecord, 'source' | 'call' | 'key'>) =>
  'n:' + fileKey + ':' + digest((r.source ?? '') + ':' + (r.call ?? r.key));
export const fileTool = (name: string) =>
  /^(?:edit|edit_file|write|write_file|apply_patch|str_replace|multiedit|replace|patch|create_file|delete_file)$/i.test(name);
export function nativePath(v: Row) {
  return stringOf(v.file_path) || stringOf(v.filePath) || stringOf(v.path) || stringOf(v.filename) || stringOf(v.file);
}
/** The preview and its on-demand version must describe exactly the same part of a call.
 * Never serialize arbitrary provider options, env or an internal SDK envelope. */
export function nativeInput(v: Row) {
  return (
    stringOf(v.command) ||
    stringOf(v.cmd) ||
    stringOf(v.commandLine) ||
    stringOf(v.prompt) ||
    nativePath(v) ||
    stringOf(v.pattern) ||
    stringOf(v.query) ||
    stringOf(v.description)
  );
}
const tokenFields: Record<string, string[]> = {
  input_tokens: ['input', 'inputTokens', 'prompt_tokens', 'input_tokens', 'promptTokenCount'],
  output_tokens: ['output', 'outputTokens', 'completion_tokens', 'output_tokens', 'candidatesTokenCount'],
  cache_read_input_tokens: ['cacheRead', 'cached', 'cached_tokens', 'cache_read_input_tokens', 'cachedContentTokenCount'],
  reasoning_tokens: ['reasoning', 'reasoning_tokens', 'thoughts', 'thoughtsTokenCount'],
};
function usage(v: Row) {
  const counts: Record<string, number> = {};
  for (const [to, keys] of Object.entries(tokenFields)) {
    const value = keys.map((k) => v[k]).find((n) => Number.isSafeInteger(n) && n >= 0);
    if (value !== undefined) counts[to] = value;
  }
  if (Number.isSafeInteger(v.cache?.read) && v.cache.read >= 0) counts.cache_read_input_tokens = v.cache.read;
  if (Object.keys(counts).length) return counts;
}

/** Leave provider instructions, reasoning, credentials, inline binaries and hidden system
 * prompts in the original store. Only project visible text and actual tool events. */
export function visible(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v))
    return v
      .map((part) => (typeof part === 'string' ? part : visiblePart(part)))
      .filter(Boolean)
      .join('\n');
  return visiblePart(v);
}
function visiblePart(value: unknown) {
  const v = objectOf(value);
  if (v.synthetic || v.ignored || v.thought || v.hidden || (v.type && !['text', 'input_text', 'output_text', 'text_delta'].includes(v.type))) return '';
  return stringOf(v.text) || stringOf(v.content);
}
function cleanPrompt(text: string, kind: NativeKind): string {
  if (kind === 'cursor' || kind === 'grok') {
    const matches = [...text.matchAll(/<user_query>([\s\S]*?)<\/user_query>/gi)];
    if (matches.length) return matches.at(-1)![1]!.trim();
    if (/^\s*<(?:system_reminder|agent_wakeup|environment_context)>/.test(text)) return '';
  }
  if (
    (kind === 'gemini' || kind === 'qwen-code') &&
    /^(?:<session_context>|This is the (?:Gemini|Qwen) CLI\b|.*\*\*Workspace Directories:\*\*\s*\n\s*- )/.test(text)
  )
    return '';
  return text;
}
/** Gemini puts user text and an internal instruction in the same content part.
 * Keep the envelope out of the transcript, and distinguish this from a queued prompt. */
function steeringHint(text: string) {
  const hint = /^User (steering update|hints):\s*<user_input>\s*([\s\S]*?)\s*<\/user_input>\s*Internal instruction:/.exec(text);
  if (!hint) return;
  return hint[1] === 'hints' ? hint[2]!.replace(/^- /gm, '') : hint[2]!;
}
// A shell receipt may be wrapped in an automatic user steering update. It
// wakes the model, but is never evidence that a human prompt was consumed.
function geminiReceipt(text: string) {
  const data = /^(?:<output>\s*([\s\S]*?)\s*<\/output>|Background execution update:\s*<background_output>\s*([\s\S]*?)\s*<\/background_output>)/.exec(
    text,
  );
  if (!data) return;
  const m =
    /^\[Background command completed (successfully|with error: [^\n]*)\. Output saved to [^\n]*[/\\]background-processes[/\\]background-([1-9]\d{0,8})\.log\]\s*([\s\S]*)$/.exec(
      data[1] ?? data[2]!,
    );
  if (!m) return;
  return {
    pid: Number(m[2]),
    status: m[1] === 'successfully' ? ('completed' as const) : ('failed' as const),
    text: m[3]!.trim() || m[1]!.replace(/^successfully$/, ''),
  };
}

function geminiShell(r: NativeRecord, call: Row) {
  if (!r.text || r.name !== 'run_shell_command') return;
  const output = /^<untrusted_context>\r?\n([\s\S]*?)\r?\n<\/untrusted_context>$/.exec(r.text)?.[1];
  if (!output) return;
  const launch = /^Command moved to background \(PID: ([1-9]\d{0,8})\)\. Output hidden\. Press Ctrl\+B to view\.$/.exec(output);
  if (launch && call.resultDisplay === output && r.status === 'completed' && r.call) {
    r.pid = Number(launch[1]);
    r.ts = when(call.timestamp) || r.ts;
    r.job = 'gemini-' + digest(r.call);
    r.k = 'job';
    r.status = 'running';
    r.text = output;
    return;
  }
  if (!output.startsWith('Output: ')) return;
  const body = output.slice(8).replace(/\r?\nProcess Group PGID: \d+$/, '');
  const exit = /\nExit Code: (-?\d{1,9})(?:\nSignal: \S+)?$/.exec(body);
  if (exit && Number(exit[1]) && (call.status === 'error' || r.status === 'failed')) r.exit = Number(exit[1]);
  r.text = body;
}
function statusOf(v: unknown): NativeRecord['status'] {
  switch (stringOf(v).toLowerCase()) {
    case 'error':
    case 'failed':
    case 'failure':
    case 'rejected':
    case 'denied':
      return 'failed';
    case 'aborted':
    case 'interrupted':
    case 'killed':
    case 'cancelled':
    case 'canceled':
    case 'stopped':
      return 'interrupted';
    case 'finished':
    case 'done':
    case 'complete':
    case 'completed':
    case 'success':
    case 'succeeded':
    case 'ok':
      return 'completed';
    default:
      return 'running';
  }
}
function errorOf(v: unknown) {
  const err = objectOf(v);
  return (stringOf(err.data?.message) || stringOf(err.message) || stringOf(v) || stringOf(err.name)).slice(0, 4096);
}

// The two OpenCode generations and Pi-style transcripts use different call and state
// envelopes. Keep a single stable call id even when a separate result row arrives.
export function toolOf(row: Row, key: string, ts: number, result = false): NativeRecord {
  const state = objectOf(row.state);
  const input = row.input ?? row.args ?? row.arguments ?? row.function?.arguments ?? state.input ?? row.toolArgs;
  const id = row.callID ?? row.callId ?? row.call_id ?? row.toolCallId ?? row.tool_call_id ?? row.tool_use_id ?? row.id;
  const output = state.output ?? state.content ?? row.output ?? row.result?.content ?? row.result ?? row.response ?? (result ? row.content : undefined);
  const responses = listOf(output).flatMap((p) =>
    p.functionResponse?.response && !p.hidden && !p.thought && (!p.functionResponse.id || p.functionResponse.id === id)
      ? [p.functionResponse.response]
      : [],
  );
  const report = row.resultDisplay?.isSubagentProgress === true ? row.resultDisplay : undefined;
  const stopped = stringOf(report?.terminateReason);
  const err = state.error ?? row.error ?? responses.find((p) => p.error)?.error;
  const status = /CANCEL|ABORT|INTERRUPT/.test(stopped)
    ? 'interrupted'
    : err || row.isError || row.is_error || row.success === false || /^(?:ERROR|MAX_TURNS|TIMEOUT|FAIL)/.test(stopped)
      ? 'failed'
      : state.status || row.status
        ? statusOf(state.status ?? row.status)
        : result || output !== undefined
          ? 'completed'
          : 'running';
  const call = typeof id === 'string' && id ? id : key;
  const agent = state.metadata?.sessionId ?? state.metadata?.sessionID ?? row.childSessionId ?? row.agentId;
  const job = state.metadata?.shellID ?? state.metadata?.jobID ?? (state.metadata?.status === 'running' ? agent : undefined);
  const code = state.metadata?.exit ?? row.exitCode ?? row.exit_code ?? row.result?.exitCode;
  const text =
    stringOf(report?.result) ||
    errorOf(err) ||
    visible(output) ||
    stringOf(output?.output) ||
    stringOf(output?.stdout) ||
    responses
      .map((r) => stringOf(r.output) || visible(r.content))
      .filter(Boolean)
      .join('\n') ||
    stringOf(row.resultDisplay);
  const diff = stringOf(state.metadata?.diff) || stringOf(row.metadata?.diff) || stringOf(row.result?.diff) || stringOf(row.resultDisplay?.fileDiff);
  return {
    k: validSession(job) ? 'job' : 'tool',
    key,
    ts,
    call,
    ...(validSession(job) ? { job } : {}),
    status: validSession(job) ? statusOf(state.metadata?.status) : status,
    name: (stringOf(row.tool) || stringOf(row.name) || stringOf(row.toolName) || stringOf(row.function?.name)).slice(0, 160),
    input: typeof input === 'string' ? (parsed(input) ?? {}) : objectOf(input),
    ...(text ? { text } : {}),
    ...(diff ? { diff } : {}),
    ...(/user (?:declined|denied|rejected)/i.test(errorOf(err)) ? { declined: true as const } : {}),
    ...(validSession(agent) ? { agent } : {}),
    ...(Number.isSafeInteger(code) ? { exit: code } : {}),
  };
}

// Kiro V3 records private reasoning and compaction summaries as assistant entries
// alongside visible replies. Only Say belongs to the conversation.
function kiroRecords(v: Row, key: string, ts: number): NativeRecord[] {
  const p = objectOf(v.payload);
  if (p.type === 'user' || (p.type === 'assistant' && p.operationType === 'Say')) {
    const text = visible(p.content);
    if (!text.trim()) return [];
    if (p.type === 'user') return [{ key, k: 'user', ts, text }];
    return [
      { key, k: 'text', ts, text },
      { key: key + ':finish', k: 'finish', ts, status: 'completed' },
    ];
  }
  // V2 writes content as {kind, data} blocks with timestamps in seconds.
  const role = v.kind;
  if (!['Prompt', 'AssistantMessage', 'ToolResults'].includes(role)) return [];
  const stamp = v.data?.meta?.timestamp;
  ts = when(typeof stamp === 'number' && stamp < 1e11 ? Math.trunc(stamp * 1000) : stamp) || ts;
  const blocks = listOf(v.data?.content);
  const plain = (parts: Row[]) =>
    parts
      .filter((b) => b.kind === 'text')
      .map((b) => stringOf(b.data))
      .filter(Boolean)
      .join('\n');
  const rows: NativeRecord[] = [];
  const text = plain(blocks);
  if (text.trim() && role !== 'ToolResults') rows.push({ key, k: role === 'Prompt' ? 'user' : 'text', ts, text });
  for (const [i, part] of blocks.entries()) {
    const result = part.kind === 'toolResult';
    if (result ? role !== 'ToolResults' : role !== 'AssistantMessage' || part.kind !== 'toolUse') continue;
    const data = objectOf(part.data);
    const callId = data.toolUseId ?? data.tool_use_id ?? data.id;
    if (!validSession(callId)) continue;
    const status = result && data.status === 'error' ? 'failed' : result ? 'completed' : 'running';
    rows.push(
      toolOf(
        { callId, status, name: data.name, input: data.input, ...(result ? { output: plain(listOf(data.content)) } : {}) },
        key + ':call:' + i,
        ts,
        result,
      ),
    );
  }
  if (role === 'AssistantMessage' && text.trim() && !blocks.some((b) => b.kind === 'toolUse')) {
    rows.push({ key: key + ':finish', k: 'finish', ts, status: 'completed' });
  }
  return rows;
}

export class RecordDecoder {
  private museIntent?: { id: string; text: string; ts: number };

  private muse(v: Row, fallback: string, defaultTs: number): NativeRecord[] {
    const ts = museTime(v.recorded_at) || defaultTs;
    const key = stringOf(v.id) || fallback;
    const p = objectOf(v.payload);
    if (v.payload_type === 'runtime.user_intent.accepted') {
      if ((p.semantic_kind?.kind && p.semantic_kind.kind !== 'chat') || (p.surface && p.surface !== 'main')) return [];
      const textOf = (blocks: unknown) => visible(listOf(blocks).filter((b) => !b.kind || b.kind === 'text'));
      const text =
        textOf(p.refill_blocks) ||
        listOf(p.model_messages)
          .filter((m) => !m.role || m.role === 'user')
          .map((m) => textOf(m.content))
          .find(Boolean);
      if (!text?.trim()) return [];
      this.museIntent = { id: stringOf(p.intent_id), text, ts };
      return [{ key, ts, k: 'user', text }];
    }
    if (v.payload_type !== 'runtime.session' || (p.kind && p.kind !== 'run') || p.task_id) return [];
    const e = objectOf(p.event);
    if (e.kind === 'started') {
      // An intent and the run it starts represent one user message. Repeated
      // identical intents are distinct. Earlier journals did not always have ids.
      const prev = this.museIntent;
      this.museIntent = undefined;
      const text = stringOf(e.prompt);
      const paired = prev && (prev.id && p.run_id ? prev.id === p.run_id : prev.text === text && Math.abs(ts - prev.ts) < 60_000);
      return !paired && text.trim() ? [{ key, ts, k: 'user', text }] : [];
    }
    if (e.kind === 'assistant_message_committed' && stringOf(e.text).trim()) return [{ key, ts, k: 'text', text: e.text }];
    if (e.kind === 'model_completed') {
      const model = stringOf(e.model);
      const counts = usage(objectOf(e.usage));
      return [{ key, ts, k: 'usage', ...(counts ? { usage: counts } : {}), ...(model && model.length < 200 ? { model } : {}) }];
    }
    if (e.kind === 'terminal') {
      const status = statusOf(e.terminal);
      this.museIntent = undefined;
      if (status !== 'running') return [{ key, ts, k: 'finish', status, ...(status === 'failed' ? { text: errorOf(e.reason) } : {}) }];
    }
    return [];
  }

  private kimi: string[] = [];
  private kimiKey?: string;

  constructor(private kind: NativeKind) {}

  *document(path: string, doc: Row) {
    let index = 0;
    for (const message of documentMessages(this.kind, path, doc)) yield* this.decode(message, 'i' + index++);
  }
  decode(raw: Row, fallback: string, defaultTs = 0): NativeRecord[] {
    const kind = this.kind;
    const v = objectOf(raw);
    const type = stringOf(v.type);
    const data = objectOf(v.data);
    const key = stringOf(v.id) || stringOf(v.uuid) || stringOf(v.messageId) || fallback;
    const ts = when(v.timestamp ?? v.time?.created ?? v.createdAt ?? v.created_at ?? v.ts) || defaultTs;
    const rows: NativeRecord[] = [];
    const add = (k: NativeRecord['k'], fields: Partial<NativeRecord>, part = '') => rows.push({ k, ts, key: key + ':' + k + part, ...fields });

    if (kind === 'muse') return museFrames(v).flatMap((r, i) => this.muse(r, fallback + ':' + i, defaultTs));
    if (kind === 'kiro') return kiroRecords(v, key, ts);

    if (kind === 'gemini' && type === 'info' && /^Request cancel(?:l)?ed\.?$/i.test(stringOf(v.content).trim())) {
      add('finish', { status: 'interrupted' });
      return rows;
    }
    if (kind === 'opencode' && type === 'synthetic') {
      const meta = objectOf(v.metadata);
      const job = meta.jobID ?? meta.shellID ?? meta.childID;
      if (!validSession(job) || !['shell', 'subagent'].includes(meta.source)) return rows;
      // The job table is transient: it is deleted as soon as this notification is appended.
      const body = stringOf(v.text)
        .replace(/^\s*<background-result\b[^>]*>\s*/i, '')
        .replace(/\s*<\/background-result>\s*$/i, '');
      add('job', {
        call: job,
        job,
        status: statusOf(meta.state),
        name: meta.source,
        text: body,
        input: { description: stringOf(v.description), agentType: stringOf(meta.agent) },
        ...(validSession(meta.childID) ? { agent: meta.childID } : {}),
        ...(Number.isSafeInteger(meta.exit) ? { exit: meta.exit } : {}),
      });
      add('wake', {});
      return rows;
    }
    if (kind === 'kimi' && type === 'context.append_loop_event') {
      const event = objectOf(v.event);
      if (event.type === 'content.part' && event.part?.type === 'text') {
        this.kimiKey ??= key;
        this.kimi.push(stringOf(event.part.text));
      }
      if (event.type === 'step.end' || event.type === 'turn.end') {
        if (this.kimi.length) add('text', { key: this.kimiKey + ':text', text: this.kimi.join('') });
        this.kimi = [];
        this.kimiKey = undefined;
        if (!event.toolCalls?.length && !event.tool_calls?.length && event.finish_reason !== 'tool_calls') add('finish', { status: 'completed' });
      }
      if (event.type === 'tool.call' || event.type === 'tool.result')
        rows.push(toolOf(objectOf(event.call ?? event), key, ts, event.type === 'tool.result'));
      return rows;
    }
    if (kind === 'kimi' && type === 'context.append_message' && (v.message?.role !== 'user' || v.message.origin?.kind !== 'user')) return rows;
    if (v.synthetic_reason && !['interjection', 'scheduler_fired', 'agent_message'].includes(v.synthetic_reason)) return rows;
    if (kind === 'codebuddy' && (type !== 'message' || v.providerData?.skipRun)) return rows;
    if (kind === 'qoder-cn' && (v.isSidechain || v.isMeta || (v.type === 'user' && v.isCompactSummary))) return rows;
    const msg = objectOf(v.message ?? (kind === 'copilot' ? data : v));
    const model =
      stringOf(msg.model?.id) ||
      stringOf(msg.model) ||
      stringOf(msg.modelInfo?.id) ||
      stringOf(msg.providerData?.model) ||
      stringOf(msg.modelID) ||
      stringOf(v.modelId) ||
      stringOf(v.modelAlias) ||
      stringOf(data.newModel);
    const provider = stringOf(msg.model?.providerID) || stringOf(msg.providerID);
    const modelId = provider && model ? provider + '/' + model : model;
    if (modelId && modelId.length < 200) add('model', { model: modelId });
    const counts = usage(objectOf(msg.usage ?? msg.tokens ?? v.usageMetadata));
    if (counts) add('usage', { usage: counts });
    if (type === 'tool.execution_start' || type === 'tool.execution_complete') {
      rows.push(toolOf(data, key, ts, type.endsWith('complete')));
      return rows;
    }
    const role = v.role ?? msg.role ?? (type === 'user.message' ? 'user' : type === 'assistant.message' || type === 'gemini' ? 'assistant' : type);
    const content = msg.content ?? msg.parts ?? msg.text;
    const parts = listOf(content);
    if (role === 'user' && !v.isMeta && !v.isSidechain && !msg.isMeta) {
      const text = cleanPrompt(visible(content), kind);
      const hint = kind === 'gemini' ? steeringHint(text) : undefined;
      const receipt = kind === 'gemini' ? geminiReceipt(hint ?? text) : undefined;
      if (receipt && (hint || text.startsWith('Background execution update:'))) add('wake', receipt);
      else if (hint) add('user', { text: hint, steering: true, ...(parts.some((p) => p.functionResponse) ? { untilIdle: true as const } : {}) });
      else if (text.trim()) add('user', { text });
    }
    const isAssistant = role === 'assistant' || role === 'model' || role === 'ai';
    if (isAssistant && visible(content).trim()) add('text', { text: visible(content) });
    const calls = [
      ...listOf(msg.toolCalls ?? msg.tool_calls ?? msg.toolRequests),
      ...parts.filter((p) => ['tool', 'toolCall', 'tool_call', 'tool_use', 'tool_result'].includes(p.type)),
    ];
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]!;
      const tool = toolOf(call, key + ':call:' + i, ts, call.type === 'tool_result');
      if (kind === 'gemini') geminiShell(tool, call);
      rows.push(tool);
    }
    if (role === 'tool' || role === 'toolResult' || role === 'tool_result') rows.push(toolOf(msg, key + ':result', ts, true));
    const stop = msg.finish ?? msg.stopReason ?? msg.stop_reason ?? msg.finishReason;
    const err = msg.error ?? msg.errorMessage ?? (type === 'error' || type === 'session.error' ? (data.error ?? data.message ?? v.message) : undefined);
    const end = ['idle', 'session.idle', 'session.shutdown', 'turn.end', 'assistant.turn_end', 'assistant.turn_end_event'].includes(type);
    const waitingForTools = /^(tool_calls|tool-calls|tool_use|toolUse|function_call)$/.test(stop) || calls.some((c) => c.type !== 'tool_result');
    if (err || stop === 'error' || stop === 'aborted' || type === 'session.error') {
      const interrupted = stop === 'aborted' || /abort|cancel|interrupt/i.test(stringOf(err?.name) + ' ' + stringOf(err?.type));
      add('finish', interrupted ? { status: 'interrupted' } : { status: 'failed', text: errorOf(err) });
    } else if (end) {
      const status = statusOf(v.outcome ?? data.status);
      add('finish', { status: status === 'running' ? 'completed' : status });
    } else if (
      isAssistant &&
      !waitingForTools &&
      !msg.partial &&
      !msg.streaming &&
      (stop || (kind !== 'opencode' && kind !== 'copilot' && visible(content).trim()))
    ) {
      add('finish', { status: 'completed', stop: stringOf(stop) });
    }
    return rows;
  }
}

export function journalRows(kind: Exclude<SessionStore, 'opencode' | 'kilo'>, path: string, full = false): NativeRecord[] {
  const session = dbSession(path);
  if (!session) return [];
  const decoder = new RecordDecoder(kind);
  return withDb(databasePath(path), (db) => journalMessages(db, kind, session, full).flatMap((msg) => decoder.decode(msg, msg.id)));
}
