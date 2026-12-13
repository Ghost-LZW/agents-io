import { createHash } from 'node:crypto';
import { inlineAgentDetail, type HarnessEvent, type ItemSummary } from '@agents-io/protocol';
import type { SessionNotification, ToolCallContent } from '@agentclientprotocol/sdk';
import type { AcpToolCallView } from './flavors.js';
import type { AcpLink } from './session.js';
import { normalizeCall } from './dialects.js';
import { detailOf, inputSummary, itemStatus, itemTypeOf, resultText } from './map.js';
import { AcpItemBodies } from './item-bodies.js';
import { FxDelegations } from './fx-delegations.js';

type Chunk = ({ role: 'user' } | { role: 'agent' }) & { text: string; id?: string };
type Tool = { role: 'tool'; view: AcpToolCallView; locations?: { path: string }[]; content?: ToolCallContent[]; result?: unknown; status?: string };
type Group = { ordinal: number; ts?: number; parts: (Chunk | Tool)[]; size: number };
const cap = 2 * 1024 * 1024;
const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);
const text = (x: unknown) => typeof x === 'string' && x.length ? x : undefined;
const object = (x: unknown) => x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : undefined;

function timestamp(n: SessionNotification): number | undefined {
  const m = object(n.update._meta) ?? object(n._meta);
  const value = m?.timestamp ?? m?.createdAt ?? m?.created_at;
  const ms = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value * (value < 1e11 ? 1000 : 1) : NaN;
  return Number.isSafeInteger(ms) && ms > 0 && ms <= Date.now() ? ms : undefined;
}

/** Only for a deliberate import. A routine load must never echo transcript content as new output.
 * Keep recent complete turns, bound retained memory and omit chain-of-thought, credentials and
 * replayed control messages. Incomplete historical tools cannot become live jobs. */
export class AcpHistory {
  private turns: Group[] = [];
  private ordinal = 0;
  private total = 0;
  private overflow = false;
  truncated = false;

  append(n: SessionNotification): void {
    const u = n.update as unknown as Record<string, unknown>;
    const user = u.sessionUpdate === 'user_message_chunk';
    const agent = u.sessionUpdate === 'agent_message_chunk';
    const id = text(u.messageId);
    if (!user && !agent && u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') return;
    const content = object(u.content);
    if (object(content?._meta)?.agentsIoInstructions === true) return;
    if (this.overflow && !user) return;
    let row = this.turns.at(-1);
    const previous = row?.parts.at(-1);
    if (!row || user && (previous?.role !== 'user' || (id && previous.id && id !== previous.id))) {
      this.overflow = false;
      row = { ordinal: this.ordinal++, ts: timestamp(n), parts: [], size: 0 };
      this.turns.push(row);
    }
    const bytes = Buffer.byteLength(JSON.stringify(u));
    if (bytes > cap || bytes + row.size > cap) {
      this.total -= row.size;
      this.turns.pop();
      this.overflow = this.truncated = true;
      return;
    }
    row.size += bytes;
    this.total += bytes;
    while (this.turns.length > 60 || this.total > cap) {
      this.total -= this.turns.shift()!.size;
      this.truncated = true;
    }
    if (user || agent) {
      const role = user ? 'user' : 'agent';
      const part = row.parts.at(-1);
      const value = text(content?.text) ?? text(object(content?.resource)?.text) ??
        (content?.type === 'resource_link' ? text(content.name) ?? text(content.uri) : undefined) ??
        (content?.type === 'image' || content?.type === 'audio' ? '[' + content.type + ']' : '');
      if (part?.role === role && (!id || !part.id || id === part.id)) part.text += value;
      else row.parts.push({ role, text: value, id });
      return;
    }
    const toolCallId = text(u.toolCallId);
    if (!toolCallId) return;
    let tool = row.parts.find((p): p is Tool => p.role === 'tool' && p.view.toolCallId === toolCallId);
    if (!tool) row.parts.push(tool = { role: 'tool', view: { toolCallId } });
    const v = tool.view;
    v.name = text(u.name) ?? v.name;
    v.kind = text(u.kind) ?? v.kind;
    v.title = text(u.title) ?? v.title;
    v.rawInput = u.rawInput ?? v.rawInput;
    v.meta = object(u._meta) ?? v.meta;
    if (Array.isArray(u.locations)) tool.locations = u.locations.filter(x => typeof x?.path === 'string');
    if (Array.isArray(u.content)) tool.content = u.content.filter(x => x && typeof x.type === 'string' && (x.type !== 'content' || x.content));
    tool.status = text(u.status) ?? tool.status;
    tool.result = u.rawOutput ?? tool.result;
  }

  *events(session: string, flavor: AcpLink['flavor'], bodies = new AcpItemBodies()): Generator<HarnessEvent> {
    const fx = new FxDelegations(bodies);
    const now = Date.now();
    for (const turn of this.turns) {
      const turnId = 'o:acp:' + hash(session + ':' + turn.ordinal);
      const base = { ts: turn.ts ?? now, turnId, level: 'primary', audience: 'status', durability: 'durable' } as const;
      if (!turn.parts.length) continue;
      yield { ...base, body: { t: 'turn.started', turnId, initiator: 'foreign', replyRoute: null, inputIds: [] } };
      for (const [i, p] of turn.parts.entries()) {
        if (p.role === 'agent') {
          if (p.text) yield { ...base, audience: 'answer', body: { t: 'text.snapshot', text: p.text, final: true } };
          continue;
        }
        const itemId = turnId + ':' + i;
        let item: ItemSummary;
        if (p.role === 'user') {
          if (!p.text) continue;
          item = { itemId, type: 'user_message', title: p.text.slice(0, 160), inputSummary: p.text, status: 'completed' };
        } else {
          const v = p.view;
          normalizeCall(flavor.name, v);
          const tool = flavor.mcpTool(v);
          const sub = !tool && flavor.subagent(v);
          const detail = sub ? inlineAgentDetail(v.rawInput, v.kind === 'workflow') : detailOf(v, p.locations, p.content);
          const status = itemStatus(p.status);
          item = { itemId, type: itemTypeOf(v, tool, sub), title: v.title ?? v.name ?? v.toolCallId,
            status: status === 'running' ? 'skipped' : status, ...(tool ? { tool } : {}),
            inputSummary: inputSummary(v.rawInput, p.locations), ...(detail ? { detail } : {}) };
          const output = resultText(p.content, p.result);
          item = flavor.name === 'fx' && sub && output
            ? fx.complete(item, v.rawInput, output)
            : bodies.describe(item, v.rawInput, output);
        }
        yield { ...base, level: 'detail', itemId, body: { t: 'item.completed', item } };
      }
      yield { ...base, body: { t: 'turn.completed', turnId, status: 'completed' } };
    }
  }
}
