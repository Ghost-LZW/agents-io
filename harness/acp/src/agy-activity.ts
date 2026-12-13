import { randomUUID } from 'node:crypto';
import type { Body, ItemSummary } from '@agents-io/protocol';

const record = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const word = (v: unknown) => typeof v === 'string' ? v.trim().slice(0, 200) : '';
const id = (v: unknown) => typeof v === 'string' && v.length <= 256 ? v.trim() : '';
type Run = 'running' | 'completed' | 'killed' | 'failed';
type Detail = Extract<NonNullable<ItemSummary['detail']>, { kind: 'subagent' }>;
type Child = {
  itemId: string; turnId?: string; label: string; run: Run; at: number; tokens?: number;
  message?: { who: 'user_message' | 'agent_message'; text: string; clipped: boolean; progress?: number };
  tools: Map<string, string>; uses: number; error?: string; output?: string; parentId?: string;
};
type Sink = (body: Body, itemId: string, turnId?: string, parentItemId?: string) => void;

/** agy sends a separate, root-addressed stream for local agents and swarm members.
 * It also mirrors child tool calls under the root using childId:callId. Neither a child
 * message nor its usage belongs to the parent's answer. */
export class ChildActivity {
  private readonly children = new Map<string, Child>();
  private readonly launches = new Map<string, { itemId: string; turnId: string; detail: Detail }>();
  constructor(private readonly sink: Sink) {}

  reset(): void {
    this.children.clear();
    this.launches.clear();
  }

  report(root: string, raw: unknown, turnId?: string, provider = 'agy'): void {
    const data = record(raw);
    if (!data || data.rootSessionId !== root || record(data._meta)?.isReplay === true) return;
    const agent = id(data.childSessionId);
    if (!agent || agent === root) return;
    const prev = this.children.get(agent);
    const launch = this.launches.get(agent);
    if (data.type === 'update') {
      const u = record(data.update);
      if (prev?.run === 'running' && u) {
        const content = record(u.content);
        if (u.sessionUpdate === 'user_message_chunk' || u.sessionUpdate === 'agent_message_chunk') {
          if (content?.type === 'text' && typeof content.text === 'string') {
            this.chunk(prev, u.sessionUpdate === 'user_message_chunk' ? 'user_message' : 'agent_message', content.text);
          }
        } else this.tool(prev, u);
      }
      return;
    }
    if (data.type !== 'status') return;
    const run = state(data.state ?? data.status);
    if (!run || (!prev && !launch && run !== 'running')) return;
    const resumed = !prev || (prev.run !== 'running' && run === 'running');
    const child: Child = resumed
      ? { itemId: launch?.itemId ?? prev?.itemId ?? provider + '-child-' + agent, turnId: turnId ?? launch?.turnId,
          label: prev?.label ?? launch?.detail.description ?? '', run, at: Date.now(), tools: new Map(), uses: 0 }
      : prev;
    const label = word(data.label ?? data.title) || child.label;
    if (typeof data.output === 'string') child.output = data.output.slice(-32_000);
    const parent = id(data.parentSessionId);
    if (parent && parent !== root && parent !== agent) child.parentId = parent;
    const tokens = typeof data.tokens === 'number' && Number.isSafeInteger(data.tokens) && data.tokens >= 0 ? data.tokens : child.tokens;
    const error = run === 'failed' ? word(record(data.error)?.message ?? data.error) : undefined;
    if (!resumed && run === child.run && label === child.label && tokens === child.tokens && error === child.error) return;
    if (!resumed && child.run !== 'running' && child.run !== run) return;
    Object.assign(child, { label, run, tokens, error });
    if (run !== 'running') this.finish(child);
    this.children.set(agent, child);
    this.publish(agent, child);
    // Retain completed identities briefly to pair status-before-result races.
    if (this.children.size > 256) {
      for (const [key, value] of this.children) if (value.run !== 'running') { this.children.delete(key); break; }
    }
  }

  /** A call can be mirrored on both feeds. Only a registered child owns its prefix. */
  routeTool(update: Record<string, unknown>): boolean {
    const call = update.toolCallId;
    if (typeof call !== 'string' || !call.includes(':')) return false;
    const child = this.children.get(call.slice(0, call.indexOf(':')));
    if (!child) return false;
    this.tool(child, update);
    return true;
  }

  /** Bind a launch result to its reported child by identity, never by order or title. */
  attach(detail: Detail, output: unknown, itemId: string, turnId: string): Detail {
    const obj = record(output);
    const agent = id(obj?.childSessionId ?? obj?.conversationId ?? obj?.conversation_id ?? obj?.agentId ?? obj?.subagent_id ?? record(obj?.metadata)?.sessionId ?? record(obj?.metadata)?.sessionID);
    if (!agent) return detail;
    const child = this.children.get(agent);
    if (child) child.itemId = itemId;
    this.launches.set(agent, { itemId, turnId, detail });
    if (this.launches.size > 256) this.launches.delete(this.launches.keys().next().value!);
    return { ...detail, agentId: agent, ...(child ? this.detail(agent, child) : {}) };
  }

  target(itemId: string, turnId?: string) {
    const hits = [...this.children].filter(([, child]) => child.itemId === itemId && child.run === 'running' &&
      (!turnId || child.turnId === turnId));
    if (hits.length !== 1) return;
    const [id, child] = hits[0]!;
    return { id, launch: child, finish: (value: unknown) => {
      const run = state(value);
      if (!run || run === 'running' || this.children.get(id) !== child || child.run !== 'running') return;
      child.run = run;
      this.finish(child);
      this.publish(id, child);
    } };
  }

  interrupt(turnId: string): void {
    for (const [agent, child] of this.children) {
      if (child.turnId !== turnId || child.run !== 'running') continue;
      child.run = 'killed';
      this.finish(child);
      this.publish(agent, child);
    }
  }

  private finish(child: Child) {
    this.flush(child);
    child.tools.clear();
  }
  // Child text stays attached to its launch. It never becomes a main prompt or answer snapshot.
  private chunk(child: Child, who: 'user_message' | 'agent_message', text: string) {
    if (!text) return;
    if (child.message && child.message.who !== who) this.flush(child);
    const m = child.message ??= { who, text: '', clipped: false };
    if (m.text.length + text.length > 32_000) m.clipped = true;
    m.text = (m.text + text).slice(-32_000);
    if (who !== 'agent_message') return;
    child.output = m.text;
    const now = Date.now();
    if (m.progress && now - m.progress < 300) return;
    m.progress = now;
    this.sink({ t: 'item.progress', itemId: child.itemId, text: m.text.slice(-240), steps: child.uses,
      elapsedMs: Math.max(0, now - child.at) }, child.itemId, child.turnId);
  }
  private flush(child: Child) {
    const m = child.message;
    child.message = undefined;
    if (!m?.text.trim()) return;
    const itemId = 'child-message-' + randomUUID();
    const user = m.who === 'user_message';
    const item: ItemSummary = { itemId, type: m.who, status: 'completed', title: user ? 'User' : 'Assistant',
      ...(user ? { inputSummary: (m.clipped ? '…' : '') + m.text } :
        { result: { preview: m.text, isError: false, truncated: m.clipped } }) };
    this.sink({ t: 'item.completed', item }, itemId, child.turnId, child.itemId);
  }
  private tool(child: Child, u: Record<string, unknown>): void {
    if (child.run !== 'running' || (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update')) return;
    this.flush(child);
    const raw = id(u.toolCallId);
    const key = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : raw;
    if (!key) return;
    const old = child.tools.get(key);
    const text = word(u.title) || word(u.name) || old;
    const ended = u.status === 'completed' || u.status === 'failed';
    if (!text || (ended ? !old : text === old)) return;
    if (ended) child.tools.delete(key);
    else {
      if (!old) child.uses++;
      child.tools.set(key, text);
    }
    const itemId = (child.itemId + ':' + key).slice(0, 512);
    const item: ItemSummary = { itemId, type: u.kind === 'execute' ? 'command' : 'tool', title: text,
      status: ended ? (u.status === 'failed' ? 'failed' : 'completed') : 'running' };
    if (!old || ended) this.sink({ t: ended ? 'item.completed' : 'item.started', item }, itemId, child.turnId, child.itemId);
    this.sink({
      t: 'item.progress', itemId: child.itemId, text, elapsedMs: Math.max(0, Date.now() - child.at), steps: child.uses,
    }, child.itemId, child.turnId);
  }

  private detail(agentId: string, child: Child): Detail {
    const stats = { toolUses: child.uses, ...(child.tokens !== undefined ? { tokens: child.tokens } : {}),
      ...(child.run === 'running' ? {} : { durationMs: Math.max(0, Date.now() - child.at) }) };
    return { ...this.launches.get(agentId)?.detail, kind: 'subagent', agentId, background: true, run: child.run, stats,
      ...(child.label ? { description: child.label } : {}), ...(child.error || child.output ? { report: { text: child.error || child.output! } } : {}) };
  }

  private publish(agent: string, child: Child): void {
    const item: ItemSummary = {
      itemId: child.itemId, type: 'subagent', title: child.label || 'Subagent',
      status: child.run === 'failed' || child.run === 'killed' ? 'failed' : 'completed',
      detail: this.detail(agent, child),
    };
    this.sink({ t: 'item.completed', item }, item.itemId, child.turnId, child.parentId ? this.children.get(child.parentId)?.itemId : undefined);
  }
}

function state(v: unknown): Run | undefined {
  switch (v) {
    case 'created': case 'pending': case 'running': case 'working': return 'running';
    case 'idle': case 'success': case 'completed': return 'completed';
    case 'cancelled': case 'killed': case 'interrupted': case 'stopped': return 'killed';
    case 'error': case 'failed': return 'failed';
    default: return;
  }
}

/** agy accepts both command-line spellings and tool-specific PascalCase names. Keep
 * the original data available for permission and diff handling. */
export function agyFields(input: unknown): unknown {
  const v = record(input);
  if (!v) return input;
  return {
    ...v,
    command: v.command ?? v.CommandLine ?? v.command_line ?? v.commandLine,
    path: v.path ?? v.file_path ?? v.Path ?? v.AbsolutePath ?? v.TargetFile ?? v.DirectoryPath,
    query: v.query ?? v.Query ?? v.Pattern,
    role: v.role ?? v.Role ?? v.TypeName,
    description: v.description ?? v.Description ?? v.Prompt,
    model: v.model ?? v.Model,
  };
}

export function agyOutput(output: unknown): unknown {
  const v = record(output);
  const combined = v?.combinedOutput ?? v?.combined_output;
  return typeof combined === 'string' ? combined : output;
}
