import { createReadStream, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ITEM_FULL_LIMITS, taskItemId, type NativeItemFull } from '@agents-io/protocol';
import { claudeTaskNotification, notificationRun } from './task-notification.js';
import { findTranscript } from './read-turns.js';
import { resultPreviewText, resultText } from './tools.js';

/*
 * The whole of one item of a Claude Code transcript (feature `session.item.full`, docs/HOSTS.md
 * §4.53), by the ids the session's events give it: a tool call's id (`toolu_…`, its input and its
 * output), a thinking block's `reasoning:<uuid>:<n>` and a person's message's `user:<uuid>:0` (the
 * observer's ids, packages/executor/src/observe/parse-claude.ts). A subagent's own calls are in its
 * transcript beside the session's (`<session>/subagents/agent-<id>.jsonl`, a workflow's agents under
 * `subagents/workflows/<run>/`): they are searched when the session's own has not the item.
 */

type Line = Record<string, any>;

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
const PASTED = /<\/?pasted_content\b[^>]*>/g;
const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** What a call was called with, as a person reads it: a command line, a subagent's prompt, else its arguments. */
export function claudeInputText(name: string, input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  const i = typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
  if (i && SHELL_TOOLS.has(name) && typeof i.command === 'string') return i.command;
  if (i && SUBAGENT_TOOLS.has(name) && typeof i.prompt === 'string') return i.prompt;
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return undefined;
  }
}

function textOf(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const texts = content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text as string);
  return texts.length ? texts.join('\n') : undefined;
}

const plain = (s: string) => s.replace(SYSTEM_REMINDER, '').replace(PASTED, '').trim();

/** What an id names: the needle a line holding it contains. */
function needleOf(itemId: string): { kind: 'tool' | 'reasoning' | 'user'; needle: string; index?: number } {
  const r = /^reasoning:([^:]+):(\d+)$/.exec(itemId);
  if (r) return { kind: 'reasoning', needle: r[1]!, index: Number(r[2]) };
  const u = /^user:([^:]+):\d+$/.exec(itemId);
  if (u) return { kind: 'user', needle: u[1]! };
  return { kind: 'tool', needle: itemId };
}

/** Every line of `path` that contains `needle`, parsed, in order (bounded; a line too long to hold is passed over). */
async function* linesWith(path: string, needles: () => string[]): AsyncGenerator<Line> {
  let read = 0;
  const stream = createReadStream(path, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      read += line.length + 1;
      if (read > ITEM_FULL_LIMITS.maxScanBytes) break;
      if (!line || line[0] !== '{' || line.length > ITEM_FULL_LIMITS.maxLineBytes) continue;
      if (line.startsWith('{"type":"api-request')) continue;
      if (!needles().some((n) => line.includes(n))) continue;
      let v: Line;
      try {
        v = JSON.parse(line) as Line;
      } catch {
        continue;
      }
      yield v;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

// A task notification is a typed user record or an in-turn queued_command attachment. A quoted tag,
// tool output or request replay in the same file is never the outcome of a background job.
function receipt(v: Line) {
  if (v.type === 'user' && v.origin?.kind === 'task-notification') {
    return claudeTaskNotification(textOf(v.message?.content) ?? '');
  }
  if (
    v.type === 'attachment' &&
    v.attachment?.type === 'queued_command' &&
    (v.attachment.origin?.kind === 'task-notification' || v.attachment.commandMode === 'task-notification')
  ) {
    return claudeTaskNotification(textOf(v.attachment.prompt) ?? '');
  }
  return undefined;
}

type TaskEnds = Map<string, ReturnType<typeof notificationRun>>;
const ends = new Map<string, { revision: string; result: Promise<TaskEnds> }>();

/** Older sessions can have a launch but no closing event. Recover the actual
 * outcome from the parent once per revision, never from a child's silence. */
export async function claudeTaskOutcome(path: string, id: string) {
  const st = statSync(path);
  const revision = [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
  let entry = ends.get(path);
  if (!entry || entry.revision !== revision) {
    const result = (async () => {
      const found: TaskEnds = new Map();
      for await (const v of linesWith(path, () => ['"task-notification"'])) {
        const n = receipt(v);
        if (n) found.set(taskItemId(n.toolUseId), notificationRun(n.status));
      }
      return found;
    })();
    entry = { revision, result };
    if (ends.size >= 8) ends.delete(ends.keys().next().value!);
    ends.set(path, entry);
    void result.catch(() => { if (ends.get(path) === entry) ends.delete(path); });
  }
  return (await entry.result).get(taskItemId(id));
}

/** One transcript file's item, or `{ found: false }`. */
export async function readClaudeItemFullIn(path: string, q: { itemId: string; cwd?: string }): Promise<NativeItemFull> {
  const id = taskItemId(q.itemId);
  const want = needleOf(id);
  // A compact id cannot appear literally in the source. Narrow the scan to
  // tool/receipt records, then compare the digest of the entire native id.
  const compact = /^item-[0-9a-f]{64}$/.test(id);
  const match = (raw: unknown) => typeof raw === 'string' && (raw === id || (compact && taskItemId(raw) === id));
  const needles = compact ? ['"tool_use"', '"server_tool_use"', '"mcp_tool_use"', '"tool_use_id"', '"task-notification"'] : [want.needle];
  const out: NativeItemFull = { found: false };
  let msgId: string | undefined;
  let tool: { name: string; input: unknown } | undefined;
  const thinking: string[] = [];
  for await (const v of linesWith(path, () => (msgId ? [want.needle, msgId] : needles))) {
    const content = v.message?.content;
    if (want.kind === 'tool') {
      const n = receipt(v);
      if (n && match(n.toolUseId)) {
        out.found = true;
        out.result = n.result ?? n.summary;
        continue;
      }
      if (v.type === 'assistant' && Array.isArray(content)) {
        for (const b of content as Line[]) {
          if ((b?.type === 'tool_use' || b?.type === 'server_tool_use' || b?.type === 'mcp_tool_use') && match(b.id)) {
            tool = { name: String(b.name ?? ''), input: b.input };
            out.found = true;
            const input = claudeInputText(tool.name, b.input);
            if (input !== undefined) out.input = input;
          } else if (typeof b?.type === 'string' && b.type.endsWith('_tool_result') && match(b.tool_use_id)) {
            out.found = true;
            out.result = JSON.stringify(b.content, null, 2);
          }
        }
      } else if (v.type === 'user' && Array.isArray(content)) {
        for (const b of content as Line[]) {
          if (b?.type !== 'tool_result' || !match(b.tool_use_id)) continue;
          out.found = true;
          const isError = b.is_error === true;
          const said = tool ? resultPreviewText(tool.name, tool.input, b.content, v.toolUseResult, isError, q.cwd) : resultText(b.content);
          out.result = said;
        }
      }
      continue;
    }
    if (want.kind === 'user') {
      if (v.uuid !== want.needle) continue;
      const text = v.type === 'attachment' ? textOf(v.attachment?.prompt) : textOf(content);
      if (text === undefined) continue;
      out.found = true;
      out.input = plain(text);
      break;
    }
    // A thinking block: the message the line belongs to holds it, over one line per block.
    if (v.type !== 'assistant' || !Array.isArray(content)) continue;
    const id = typeof v.message?.id === 'string' ? v.message.id : undefined;
    if (!msgId) {
      if (v.uuid !== want.needle) continue;
      msgId = id ?? `uuid:${want.needle}`;
      out.found = true;
    } else if (id !== msgId) continue;
    for (const b of content as Line[]) {
      if (b?.type === 'thinking' && typeof b.thinking === 'string') thinking.push(b.thinking);
    }
  }
  if (want.kind === 'reasoning' && out.found) out.text = thinking.join('\n\n');
  return out;
}

/** The transcripts of a session's subagents (its agents' and its workflows' agents'), newest first. */
export function claudeSubagentFiles(transcript: string): string[] {
  const dir = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  const out: { path: string; mtime: number }[] = [];
  const walk = (d: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      if (n.startsWith('agent-') && n.endsWith('.jsonl')) {
        try {
          out.push({ path: p, mtime: statSync(p).mtimeMs });
        } catch {}
      } else if (depth < 2 && (n === 'workflows' || n.startsWith('wf_'))) walk(p, depth + 1);
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => b.mtime - a.mtime).map((x) => x.path);
}

/** The item from the session's transcript at `path`, else from its subagents' transcripts. */
export async function readClaudeItemFullFile(path: string, q: { itemId: string; cwd?: string }): Promise<NativeItemFull> {
  const own = await readClaudeItemFullIn(path, q);
  if (own.found) return own;
  for (const sub of claudeSubagentFiles(path)) {
    const hit = await readClaudeItemFullIn(sub, q);
    if (hit.found) return hit;
  }
  return { found: false };
}

/** The item of session `nativeId` in config dir `configDir`; undefined without its transcript. */
export async function readClaudeItemFull(configDir: string, nativeId: string, q: { itemId: string; cwd?: string }): Promise<NativeItemFull | undefined> {
  const path = findTranscript(configDir, nativeId);
  if (!path) return undefined;
  return readClaudeItemFullFile(path, q);
}
