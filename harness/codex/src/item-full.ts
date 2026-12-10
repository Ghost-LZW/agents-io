import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { ITEM_FULL_LIMITS, type NativeItemFull } from '@agents-io/protocol';
import { codexPastInfo } from './past.js';

/*
 * The whole of one item of a Codex rollout (feature `session.item.full`, docs/HOSTS.md §4.53): the
 * `item_completed` event of that id (`user:<id>` for a person's message, as the observer names it;
 * a rollout item without an id by the observer's `cx:<file>:<ordinal>:<n>`), its parts as a person
 * reads them: a command's command line and output, a tool's arguments and result, a thinking
 * block's text, a spawned agent's prompt and what it returned.
 */

type Line = Record<string, any>;

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const json = (v: unknown): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return undefined;
  }
};

function contentText(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return json(v);
  const parts = v.map((c: Line) => (typeof c?.text === 'string' ? c.text : json(c) ?? '')).filter(Boolean);
  return parts.length ? parts.join('\n') : undefined;
}

/** A completed rollout item's parts. */
export function codexItemParts(item: Line): Omit<NativeItemFull, 'found'> {
  const t = String(item.type ?? '');
  const lower = t.charAt(0).toLowerCase() + t.slice(1);
  switch (lower) {
    case 'commandExecution': {
      const cmd = Array.isArray(item.command) ? item.command.join(' ') : str(item.command);
      const out = str(item.aggregated_output) ?? str(item.aggregatedOutput) ?? str(item.formatted_output) ?? str(item.formattedOutput);
      return { ...(cmd !== undefined ? { input: cmd } : {}), ...(out !== undefined ? { result: out } : {}) };
    }
    case 'fileChange': {
      const changes = item.changes;
      const diffs: string[] = [];
      const list = Array.isArray(changes) ? changes : changes && typeof changes === 'object' ? Object.entries(changes).map(([p, c]) => ({ path: p, ...(c as Line) })) : [];
      for (const c of list as Line[]) {
        const d = str(c?.unified_diff) ?? str(c?.diff) ?? str(c?.patch) ?? str(c?.content);
        if (d) diffs.push(c.path ? `${c.path}\n${d}` : d);
      }
      const patch = str(item.patch) ?? str(item.diff);
      const result = diffs.length ? diffs.join('\n\n') : patch;
      const paths = (list as Line[]).map((c) => str(c?.path)).filter(Boolean).join('\n');
      return { ...(result !== undefined ? { result } : {}), ...(paths ? { input: paths } : {}) };
    }
    case 'mcpToolCall': {
      const input = json(item.arguments ?? item.args ?? item.input);
      const result = item.error !== undefined && item.error !== null ? json(item.error) : contentText(item.result?.content ?? item.result);
      return { ...(input !== undefined ? { input } : {}), ...(result !== undefined ? { result } : {}) };
    }
    case 'reasoning': {
      const summary = Array.isArray(item.summary_text) ? item.summary_text : Array.isArray(item.summary) ? item.summary : [];
      const parts = (summary as unknown[]).map((s) => (typeof s === 'string' ? s : str((s as Line)?.text) ?? '')).filter(Boolean);
      const raw = Array.isArray(item.content) ? (item.content as unknown[]).map((s) => (typeof s === 'string' ? s : str((s as Line)?.text) ?? '')).filter(Boolean) : [];
      const text = [...parts, ...raw].join('\n\n') || str(item.text);
      return text !== undefined ? { text } : {};
    }
    case 'userMessage': {
      const content = Array.isArray(item.content) ? item.content : [];
      const text = (content as Line[]).map((c) => str(c?.text) ?? '').filter(Boolean).join('\n') || str(item.message) || str(item.text);
      return text !== undefined ? { input: text } : {};
    }
    case 'agentMessage': {
      const text = str(item.text) ?? contentText(item.content);
      return text !== undefined ? { text } : {};
    }
    case 'subAgentActivity':
    case 'collabAgentToolCall': {
      const input = str(item.prompt) ?? json(item.arguments);
      const result = str(item.result) ?? str(item.error) ?? json(item.agents_states ?? item.agentsStates);
      return { ...(input !== undefined ? { input } : {}), ...(result !== undefined ? { result } : {}) };
    }
    default: {
      const input = json(item.arguments ?? item.input ?? item.query ?? item.action);
      const result = item.error !== undefined && item.error !== null ? json(item.error) : contentText(item.result ?? item.output);
      return { ...(input !== undefined ? { input } : {}), ...(result !== undefined ? { result } : {}) };
    }
  }
}

/** One rollout's item, or `{ found: false }`. */
export async function readCodexItemFullFile(path: string, q: { itemId: string }): Promise<NativeItemFull> {
  const id = q.itemId.startsWith('user:') ? q.itemId.slice(5) : q.itemId;
  const synthetic = /^cx:[^:]+:(\d+):(\d+)$/.exec(id);
  let read = 0;
  let lineSeq = 0;
  let turnSeq = 0;
  let fileSeq = 0;
  const stream = createReadStream(path, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      read += line.length + 1;
      if (read > ITEM_FULL_LIMITS.maxScanBytes) break;
      if (!line || line[0] !== '{' || line.length > ITEM_FULL_LIMITS.maxLineBytes) continue;
      lineSeq++;
      if (!synthetic && !line.includes(id)) continue;
      let v: Line;
      try {
        v = JSON.parse(line) as Line;
      } catch {
        continue;
      }
      const p = v.payload as Line | undefined;
      if (v.type !== 'event_msg' || !p) continue;
      if (p.type === 'task_started') turnSeq = 0;
      if (p.type !== 'item_completed' || !p.item || typeof p.item !== 'object') continue;
      turnSeq++;
      fileSeq++;
      const item = p.item as Line;
      const ord = typeof v.ordinal === 'number' ? v.ordinal : lineSeq;
      const hit = item.id === id || (synthetic !== null && !item.id && String(ord) === synthetic[1] && (String(turnSeq) === synthetic[2] || String(fileSeq) === synthetic[2]));
      if (!hit) continue;
      return { found: true, ...codexItemParts(item) };
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { found: false };
}

/** The item of thread `nativeId` in Codex home `home`; undefined without its rollout. */
export async function readCodexItemFull(home: string, nativeId: string, q: { itemId: string }): Promise<NativeItemFull | undefined> {
  const info = await codexPastInfo(home, nativeId);
  if (!info?.transcriptPath) return undefined;
  return readCodexItemFullFile(info.transcriptPath, q);
}
