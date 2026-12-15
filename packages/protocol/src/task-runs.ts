import { createHash } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { ItemDetail, ItemSummary } from './events.js';

/** A signed tool id may be many KiB. Use the existing task key as its stable,
 * queryable identity, without sending the signature or cutting off its unique suffix. */
export function taskItemId(id: string): string {
  return id.length <= 128 ? id : 'item-' + createHash('sha256').update(id).digest('hex');
}

/** Common facts reported by structured tool calls. Never infer execution from a title or command text. */
export function commandExecution(value: unknown): ItemSummary['execution'] {
  if (!value || typeof value !== 'object') return;
  const v = value as Record<string, unknown>;
  const exit = v.exitCode ?? v.exit_code;
  const ms = v.durationMs ?? v.duration_ms;
  const fields: NonNullable<ItemSummary['execution']> = {};
  if (typeof exit === 'number' && Number.isSafeInteger(exit)) fields.exitCode = exit;
  if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms < Number.MAX_SAFE_INTEGER) fields.durationMs = Math.round(ms);
  return Object.keys(fields).length ? fields : undefined;
}

/** Details shared by inline subagent calls. Only structured role, model and description fields. */
export function inlineAgentDetail(input: unknown, workflow: boolean): ItemDetail {
  const fields = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const word = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 200) : undefined;
  const agentType = workflow ? 'workflow' : word(fields.subagent_type ?? fields.agentType ?? fields.role ?? fields.Role);
  const description = word(fields.description ?? fields.Description);
  const model = word(fields.model);
  return { kind: 'subagent', ...(agentType ? { agentType } : {}), ...(description ? { description } : {}), ...(model ? { model } : {}) };
}

/** Summary shared by session listings and the owner's agent directory. */
export const SessionTaskCounts = Type.Object({
  running: Type.Integer({ minimum: 0 }), awaited: Type.Integer({ minimum: 0 }), revision: Type.Integer({ minimum: 0 }),
  subagent: Type.Integer({ minimum: 0 }), workflow: Type.Integer({ minimum: 0 }), command: Type.Integer({ minimum: 0 }),
  partial: Type.Optional(Type.Literal(true)),
});

/** Lifecycle metadata only. The owning item remains the source of any prompt, command and output. */
export interface SessionTask {
  taskId: string;
  itemId: string;
  kind: 'subagent' | 'workflow' | 'command';
  state: 'running' | 'exited' | 'failed' | 'killed' | 'lost';
  startedAt: number;
  endedAt?: number;
  agentId?: string;
  agentType?: string;
  model?: string;
  stats?: { durationMs?: number; tokens?: number; toolUses?: number };
  exitCode?: number;
  /** The launch returned while the run continued. */
  background?: true;
}

export interface SessionTaskSnapshot {
  head: number;
  tasks: SessionTask[];
  partial?: true;
}
