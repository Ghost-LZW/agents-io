import { createReadStream, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { readClaudeItemFullFile } from '@agents-io/harness-claude-code';
import { readCodexItemFullFile } from '@agents-io/harness-codex';
import { ITEM_FULL_LIMITS, type NativeItemFull } from '@agents-io/protocol';
import { nativeKind } from './native-kind.js';
import { readNativeFull } from './native-details.js';
import type { ObservedKind } from './bind.js';
import { agyCommandInput, decodeAgyArg } from './parse-agy.js';

/*
 * The whole of one item of an observed (or pane-hosted) session, from its transcript on this machine
 * (feature `session.item.full`, docs/HOSTS.md §4.53), by the ids its parser gave the item.
 */

type Line = Record<string, any>;

/** agy's own transcript cuts long texts (`<truncated N bytes>`); the full one beside it, when there is one, does not. */
function agyFullPath(path: string): string {
  const full = join(dirname(path), 'transcript_full.jsonl');
  return existsSync(full) ? full : path;
}

const TIMESTAMPS = /^\[(?:call|result)[^\]]*\]\s*/gm;

/** The steps of an agy transcript with the given indices (the last line of each index wins: a step is rewritten as it settles). */
async function agySteps(path: string, want: Set<number>): Promise<Map<number, Line>> {
  const out = new Map<number, Line>();
  let read = 0;
  let seq = 0;
  const stream = createReadStream(path, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      read += line.length + 1;
      if (read > ITEM_FULL_LIMITS.maxScanBytes) break;
      if (!line || line[0] !== '{' || line.length > ITEM_FULL_LIMITS.maxLineBytes) continue;
      let v: Line;
      try {
        v = JSON.parse(line) as Line;
      } catch {
        continue;
      }
      const idx = typeof v.step_index === 'number' && Number.isInteger(v.step_index) && v.step_index >= 0 ? v.step_index : ++seq;
      if (typeof v.step_index === 'number' && v.step_index > seq) seq = v.step_index;
      if (want.has(idx)) out.set(idx, v);
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return out;
}

function argsText(raw: unknown, name: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = decodeAgyArg(x);
    const command = agyCommandInput(name, o, v);
    if (command) return command.omitted !== undefined ? undefined : command.text;
    for (const k of ['CommandLine', 'command', 'Prompt', 'prompt']) if (typeof o[k] === 'string' && Object.keys(o).filter((x) => x !== 'toolSummary' && x !== 'toolAction').length <= 3) return o[k] as string;
    return JSON.stringify(o, null, 2);
  }
  return JSON.stringify(v, null, 2);
}

const stepText = (v: Line | undefined, field: string): string | undefined => {
  const s = v?.[field];
  return typeof s === 'string' && s.trim() ? s : undefined;
};

/** One item of an agy transcript, by the parser's ids (`ag:<file>:s<n>:t<k>`, `…:think`, `…:res`, `user:<file>:s<n>`). */
export async function readAgyItemFullFile(path: string, q: { itemId: string }): Promise<NativeItemFull> {
  const src = agyFullPath(path);
  const tool = /^ag:[^:]+:s(\d+):t(\d+)$/.exec(q.itemId);
  const think = /^ag:[^:]+:s(\d+):think$/.exec(q.itemId);
  const res = /^ag:[^:]+:s(\d+):res$/.exec(q.itemId);
  const user = /^user:[^:]+:s(\d+)$/.exec(q.itemId);
  if (tool) {
    const step = Number(tool[1]);
    const k = Number(tool[2]);
    const steps = await agySteps(src, new Set([step, step + 1 + k]));
    const call = Array.isArray(steps.get(step)?.tool_calls) ? (steps.get(step)!.tool_calls as Line[])[k] : undefined;
    if (!call) return { found: false };
    const r = steps.get(step + 1 + k);
    const out = stepText(r, 'error') ?? stepText(r, 'content');
    const input = argsText(call.args, typeof call.name === 'string' ? call.name : '');
    return { found: true, ...(input !== undefined ? { input } : {}), ...(out !== undefined ? { result: out.replace(TIMESTAMPS, '') } : {}) };
  }
  if (think || res || user) {
    const step = Number((think ?? res ?? user)![1]);
    const v = (await agySteps(src, new Set([step]))).get(step);
    if (!v) return { found: false };
    if (think) {
      const text = stepText(v, 'thinking');
      return { found: true, ...(text !== undefined ? { text } : {}) };
    }
    if (user) {
      const text = stepText(v, 'content');
      return { found: true, ...(text !== undefined ? { input: text } : {}) };
    }
    const out = stepText(v, 'error') ?? stepText(v, 'content');
    return { found: true, ...(out !== undefined ? { result: out.replace(TIMESTAMPS, '') } : {}) };
  }
  return { found: false };
}

/** One item of an observed session's transcript at `file`, of harness `kind`. */
export async function readObservedItemFull(kind: ObservedKind, file: string, q: { itemId: string; cwd?: string; nativeId?: string }): Promise<NativeItemFull> {
  if (kind === 'claude-code') return readClaudeItemFullFile(file, q);
  if (kind === 'codex') return readCodexItemFullFile(file, q);
  if (nativeKind(kind)) return readNativeFull(kind, file, q);
  return readAgyItemFullFile(file, q);
}
