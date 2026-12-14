import { basename, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NativeKind } from './native-kind.js';

type Row = Record<string, any>;
const list = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) : []);
const text = (v: unknown) => (typeof v === 'string' ? v : '');
export const localDocument = (kind: NativeKind): kind is 'amp' | 'auggie' => kind === 'amp' || kind === 'auggie';

/** Amp also leaves server-only thread stubs behind. Auggie writes subagent histories in
 * the same directory as CLI chats. Neither is a process's own conversation. Check the
 * embedded id on every read, including after atomic replacement and on-demand paging. */
export function documentHeader(kind: 'amp' | 'auggie', file: string, doc: Row) {
  const id = basename(file, '.json');
  if (kind === 'amp') {
    if (!/^T-[a-f0-9-]{36}$/i.test(id) || doc.id !== id || !Array.isArray(doc.messages) || !doc.messages.length) return;
    const env = doc.env?.initial;
    if (env?.platform?.client && !/^cli$/i.test(env.platform.client)) return;
    const uri = text(env?.trees?.[0]?.uri);
    if (!uri.startsWith('file:')) return;
    try {
      const cwd = fileURLToPath(uri);
      if (!isAbsolute(cwd)) return;
      const version = text(env?.platform?.clientVersion).slice(0, 64);
      return { id, cwd: resolve(cwd), created: doc.created, version };
    } catch {
      return;
    }
  }
  if (doc.sessionId !== id || doc.rootTaskUuid || !Array.isArray(doc.chatHistory) || !doc.chatHistory.length) return;
  let cwd = '';
  for (const { exchange } of list(doc.chatHistory)) {
    const ide = list(exchange?.request_nodes).find((n) => n.ide_state_node)?.ide_state_node;
    const folder = ide?.workspace_folders?.[0];
    cwd = text(ide?.current_terminal?.current_working_directory) || text(folder?.folder_root) || text(folder?.repository_root);
    if (cwd) break;
  }
  return { id, cwd: isAbsolute(cwd) ? resolve(cwd) : undefined, created: doc.created, version: undefined };
}

function ampPart(p: Row) {
  if (p.type !== 'tool_result') return p;
  const run = p.run;
  if (!run || !p.toolUseID) return {};
  const declined = run.status === 'rejected-by-user';
  return {
    type: 'tool_result',
    tool_use_id: p.toolUseID,
    status: declined ? 'rejected' : run.status,
    result: run.result,
    error: declined ? 'User declined' : run.error,
  };
}

function* ampMessages(doc: Row) {
  for (const [i, m] of list(doc.messages).entries()) {
    if (m.hidden || m.isMeta || m.synthetic || !['user', 'assistant'].includes(m.role)) continue;
    const usage = m.usage,
      state = m.state;
    const content =
      typeof m.content === 'string'
        ? m.content
        : list(m.content)
            .filter((p) => !p.hidden && !p.synthetic)
            .map(ampPart);
    yield {
      role: m.role,
      id: 'amp:' + (m.messageId ?? i),
      timestamp: m.meta?.sentAt ?? usage?.timestamp,
      content,
      model: usage?.model,
      usage: usage && { ...usage, cache_read_input_tokens: usage.cacheReadInputTokens },
      streaming: state?.type === 'streaming',
      stopReason: state?.type === 'cancelled' ? 'aborted' : state?.type === 'error' ? 'error' : state?.stopReason,
      error: state?.type === 'error' ? state.error : undefined,
    };
  }
}

// A single exchange may contain several tool executions and usage records. Its
// response_text is already assembled. Do not replay thinking or the IDE state.
function* auggieMessages(doc: Row) {
  for (const [i, { exchange: e }] of list(doc.chatHistory).entries()) {
    if (!e || e.hidden || e.is_hidden) continue;
    const key = 'aug:' + (text(e.request_id) || i);
    const nodes = list(e.response_nodes);
    const requests = list(e.request_nodes);
    const prompt =
      text(e.request_message) ||
      requests
        .filter((n) => !n.hidden)
        .map((n) => text(n.text_node?.content))
        .filter(Boolean)
        .join('\n');
    const answer = text(e.response_text);
    yield {
      id: key + ':input',
      role: 'user',
      content: prompt,
      timestamp: e.timestamp_ms ?? requests[0]?.timestamp_ms,
      modelId: e.model_id ?? doc.agentState?.modelId,
    };
    for (const [j, node] of nodes.entries()) {
      if (node.hidden || node.is_hidden) continue;
      const id = key + ':node:' + (node.id ?? j);
      const tool = node.tool_use;
      const call = tool?.tool_name
        ? {
            type: 'tool_use',
            id: tool.tool_use_id ?? tool.id ?? id,
            name: tool.tool_name,
            input: tool.input ?? tool.input_json,
            status: tool.status ?? (answer ? 'completed' : 'running'),
          }
        : undefined;
      if (call || node.token_usage)
        yield { id, role: 'assistant', timestamp: node.timestamp_ms, usage: node.token_usage, content: call ? [call] : [], partial: true };
    }
    if (answer) yield { id: key + ':answer', role: 'assistant', content: answer, timestamp: nodes.at(-1)?.timestamp_ms };
  }
}

export function documentMessages(kind: NativeKind, path: string, doc: Row): Iterable<Row> {
  if (!localDocument(kind)) return list(doc.messages ?? doc.history);
  if (!documentHeader(kind, path, doc)) return [];
  return kind === 'amp' ? ampMessages(doc) : auggieMessages(doc);
}
