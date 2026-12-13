import type { ItemClip, ItemDetail, ItemFullSizes } from '@agents-io/protocol';
import { claudeInputText, SHELL_TOOLS } from './item-full.js';

/*
 * A Claude Code subagent as one item (`ItemDetail` kind `subagent`, feature `item.subagent`,
 * docs/HOSTS.md §4.54): an `Agent` / `Task` call (its `subagent_type`, `description`, `prompt`,
 * `run_in_background`; its result's `agentId`, `resolvedModel`, `totalDurationMs`, `totalTokens`,
 * `totalToolUseCount`, report), and a `Workflow` call (a script that runs many agents in the
 * background: its `meta.name` and `description`; its result's `runId`). A background run's end comes
 * later as a `<task-notification>` naming the call (`claudeTaskNotification`).
 */

export const PROMPT_CLIP = 4000;
export const REPORT_CLIP = 8000;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);

/** A bounded text: whole, or its first `max` characters with `cut` and the whole's size. */
export function clipText(text: string, max: number): ItemClip {
  if (text.length <= max) return { text };
  let end = max;
  const c = text.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), cut: true, bytes: Buffer.byteLength(text, 'utf8') };
}

/** A workflow script's `meta.name` and `meta.description`, as it writes them. */
export function workflowMeta(script: unknown): { name?: string; description?: string } {
  if (typeof script !== 'string') return {};
  const head = script.slice(0, 4000);
  const name = /\bname\s*:\s*(['"`])((?:(?!\1)[^\\]|\\.){1,200})\1/.exec(head)?.[2];
  const description = /\bdescription\s*:\s*(['"`])((?:(?!\1)[^\\]|\\.){1,1000})\1/.exec(head)?.[2];
  return { ...(name ? { name } : {}), ...(description ? { description } : {}) };
}

export const WORKFLOW_TOOL = 'Workflow';

/**
 * The `subagent` detail of a call, or undefined for a call that is no subagent. `structured` is the
 * call's `tool_use_result` once it returned, `report` its report as a person reads it.
 */
export function claudeSubagentDetail(tool: string, input: unknown, structured?: unknown, report?: string, isError = false): ItemDetail | undefined {
  const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const r = structured && typeof structured === 'object' && !Array.isArray(structured) ? (structured as Record<string, unknown>) : undefined;
  if (tool === WORKFLOW_TOOL) {
    const meta = workflowMeta(i.script);
    return {
      kind: 'subagent',
      agentType: 'workflow',
      ...(str(r?.runId) ? { agentId: str(r?.runId) } : {}),
      ...((str(r?.summary) ?? meta.description ?? meta.name ?? str(r?.workflowName)) ? { description: (str(r?.summary) ?? meta.description ?? meta.name ?? str(r?.workflowName))!.slice(0, 1000) } : {}),
      background: true,
      run: isError ? 'failed' : 'running',
    };
  }
  if (tool !== 'Agent' && tool !== 'Task') return undefined;
  const prompt = str(i.prompt);
  const background = i.run_in_background === true || r?.status === 'async_launched' || r?.isAsync === true;
  const stats = {
    ...(count(r?.totalDurationMs) !== undefined ? { durationMs: count(r?.totalDurationMs) } : {}),
    ...(count(r?.totalTokens) !== undefined ? { tokens: count(r?.totalTokens) } : {}),
    ...(count(r?.totalToolUseCount) !== undefined ? { toolUses: count(r?.totalToolUseCount) } : {}),
  };
  const ended = r !== undefined && !background;
  return {
    kind: 'subagent',
    ...(str(i.subagent_type) ?? str(r?.agentType) ? { agentType: (str(i.subagent_type) ?? str(r?.agentType))!.slice(0, 200) } : {}),
    ...(str(r?.agentId) ? { agentId: str(r?.agentId) } : {}),
    ...(str(i.description) ? { description: str(i.description)!.slice(0, 1000) } : {}),
    ...(prompt ? { prompt: clipText(prompt, PROMPT_CLIP) } : {}),
    ...(report && ended ? { report: clipText(report, REPORT_CLIP) } : {}),
    ...(str(r?.resolvedModel) ?? str(i.model) ? { model: (str(r?.resolvedModel) ?? str(i.model))!.slice(0, 200) } : {}),
    ...(background ? { background: true as const, run: isError ? ('failed' as const) : ('running' as const) } : {}),
    ...(Object.keys(stats).length ? { stats } : {}),
  };
}

/** What a `<task-notification>` says: the call it ends, how it ended, its summary and its result. */
export function claudeTaskNotification(text: string): { toolUseId: string; taskId?: string; status?: string; summary?: string; result?: string } | undefined {
  if (!text.includes('<task-notification>')) return undefined;
  const tag = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim();
  const toolUseId = tag('tool-use-id');
  if (!toolUseId) return undefined;
  const taskId = tag('task-id');
  const status = tag('status');
  const summary = tag('summary');
  const result = tag('result');
  return { toolUseId, ...(taskId ? { taskId } : {}), ...(status ? { status } : {}), ...(summary ? { summary } : {}), ...(result ? { result } : {}) };
}

/** Preserve explicit cancellation separately from a tool failure. */
export const notificationRun = (status: string | undefined): 'completed' | 'failed' | 'killed' =>
  status === 'stopped' || status === 'killed' ? 'killed' : status === 'completed' || status === undefined ? 'completed' : 'failed';

/**
 * `ItemSummary.full` of a call: the parts its event shows cut, with each whole's size (feature
 * `session.item.full`). `resultCut`: its `result.preview` was cut from `result`.
 */
export function claudeFullSizes(tool: string, input: unknown, inputSummary: string | undefined, result?: { text: string; cut: boolean }): ItemFullSizes | undefined {
  const out: ItemFullSizes = {};
  const whole = claudeInputText(tool, input);
  // Collapsing whitespace can change a command, even a short one (heredocs, quoted spaces).
  const shown = SHELL_TOOLS.has(tool) ? whole : whole?.replace(/\s+/g, ' ').trim();
  if (whole !== undefined && whole.trim() && shown !== (inputSummary ?? '')) out.input = Buffer.byteLength(whole, 'utf8');
  if (result?.cut) out.result = Buffer.byteLength(result.text, 'utf8');
  return out.input !== undefined || out.result !== undefined ? out : undefined;
}
