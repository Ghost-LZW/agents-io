import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { claudeTaskOutcome, clipText, REPORT_CLIP } from '@agents-io/harness-claude-code';
import { isCallItem, taskItemId, type HarnessEvent, type ItemDetail, type ItemSummary, type NativeItemChildren } from '@agents-io/protocol';
import { workflowEntries, workflowState, type WorkflowAgent } from './workflows.js';
import type { ObservedKind } from './bind.js';
import { fileKeyOf } from './discover.js';
import { NativeParser } from './parse-native.js';
import { geminiChildRecords } from './native-details.js';
import { openCodeRows } from './native-opencode.js';
import { dbSession } from './native-history.js';
import { openCodeStore } from './native-kind.js';
import { digest } from './native-records.js';
import { nativeKind } from './native-kind.js';
import { AgyTranscriptParser } from './parse-agy.js';
import { ClaudeTranscriptParser } from './parse-claude.js';
import { CodexTranscriptParser } from './parse-codex.js';
import { agyKey } from './parse-agy.js';
import { codexKey } from './parse-codex.js';
import { CLAUDE_SKIP_PREFIXES, claudeKey, JsonlTail } from './tail.js';

/*
 * Subagents of an observed (or pane-hosted) session (feature `item.subagent`, docs/HOSTS.md §4.54):
 * where each one's own record is, what it is doing now (`SubagentWatch`: `item.progress` on its item
 * while it runs), and its own conversation on demand (`readItemChildren`: `session.item.children`).
 *
 * One way for every harness: a subagent item names its run (Claude Code: the call's id, which its
 * `agent-<id>.meta.json` gives as `toolUseId`, or `subagent:<agent id>`; a workflow: its run's
 * directory; Codex and agy: the child conversation's id, `detail.agentId`), the run's record is a
 * transcript the session's own parser reads (Claude Code's with `sidechain`), and what it gives is
 * items, words and an end.
 *
 * Claude Code (2.1) keeps a session's subagents beside its transcript:
 *   <session>/subagents/agent-<id>.jsonl, agent-<id>.meta.json {agentType, description, toolUseId, requestShape, finished}
 *   <session>/subagents/workflows/<run>/agent-<id>.jsonl / .meta.json {description, workflowPhase}, journal.jsonl
 *   <session>/workflows/<run>.json (written when the run ended)
 */

type Line = Record<string, any>;

/** A record that has not moved for this long is not running any more (its harness went away). */
export const SUBAGENT_STALL_MS = 20 * 60_000;
/** How often a running subagent's record is looked at, at most. */
const WATCH_EVERY_MS = 1000;
/** Steps (items) of one child read at most. */
const CHILD_ITEMS_MAX = 5000;

type ChildProgress = {
  text?: string; steps: number; ended: boolean; stale: boolean; words?: string;
  outcome?: 'completed' | 'failed' | 'killed';
};

interface ChildParser {
  line(value: unknown): HarnessEvent[];
  /** The message still buffered (Claude Code's last words before a line closes them). */
  settle?(): HarnessEvent[];
}

function parserFor(kind: ObservedKind, path: string): ChildParser {
  const fileKey = fileKeyOf(basename(path), path);
  if (kind === 'codex') return new CodexTranscriptParser({ fileKey });
  if (kind === 'agy') return new AgyTranscriptParser({ fileKey });
  return new ClaudeTranscriptParser({ fileKey, sidechain: true });
}

function tailFor(kind: ObservedKind, path: string): JsonlTail {
  if (kind === 'codex') return new JsonlTail(path, { keyOf: codexKey });
  if (kind === 'agy') return new JsonlTail(path, { keyOf: agyKey, verifyTail: true });
  return new JsonlTail(path, { skipPrefixes: CLAUDE_SKIP_PREFIXES, keyOf: claudeKey });
}

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** A subagent's own record, read as it grows: its items, its calls, what it said last, and whether it ended. */
export class ChildRead {
  private readonly tail: JsonlTail;
  private readonly parser: ChildParser;
  readonly items = new Map<string, ItemSummary>();
  private readonly calls = new Set<string>();
  private lastMessage?: { turn?: string; text: string; id: string };
  private messages = 0;
  words: string | undefined;
  latest: string | undefined;
  ended = false;
  /** When it last changed (ms; the file's time when it has no lines yet). */
  lastAt = 0;
  startedAt: number | undefined;

  constructor(
    readonly kind: ObservedKind,
    readonly path: string,
    private readonly includeMessages = false,
  ) {
    this.tail = tailFor(kind, path);
    this.parser = parserFor(kind, path);
  }

  get steps(): number {
    return this.calls.size;
  }

  /** Read what was added; true when something changed. */
  poll(): boolean {
    let changed = false;
    for (;;) {
      const r = this.tail.poll();
      if (r.rewritten === 'lost') {
        this.tail.reset(0);
        continue;
      }
      if (!r.lines.length) break;
      for (const l of r.lines) for (const e of this.parser.line(l.value)) if (this.take(e)) changed = true;
    }
    for (const e of this.parser.settle?.() ?? []) if (this.take(e)) changed = true;
    if (changed || !this.lastAt) {
      try {
        this.lastAt = Math.max(this.lastAt, statSync(this.path).mtimeMs);
      } catch {}
    }
    return changed;
  }

  private take(e: HarnessEvent): boolean {
    const b = e.body;
    if (this.startedAt === undefined && e.ts) this.startedAt = e.ts;
    if (b.t === 'item.started' || b.t === 'item.completed') {
      const it = b.item;
      if (it.type === 'user_message' && !this.includeMessages) return false;
      if (it.type === 'user_message') this.lastMessage = undefined;
      if (it.status === 'running' || it.type === 'user_message') this.ended = false;
      if (!this.includeMessages && !this.items.has(it.itemId) && this.items.size >= CHILD_ITEMS_MAX) return false;
      const was = this.items.get(it.itemId);
      this.items.set(it.itemId, was ? { ...was, ...it } : it);
      // Only a call is a step: its thinking (`reasoning`, a thinking block with no words titled
      // "thinking"), words and notes are never counted nor its latest step.
      if (!isCallItem(it)) return true;
      this.calls.add(it.itemId);
      this.latest = it.title;
      return true;
    }
    if (b.t === 'text.snapshot') {
      if (!b.text.trim()) return false;
      if (this.includeMessages) {
        const last = this.lastMessage;
        // Several providers repeat the final snapshot after the last tool or
        // extend a prior snapshot while streaming an answer.
        const extendsPrevious = last && last.turn === e.turnId && b.text.startsWith(last.text);
        const itemId = extendsPrevious ? last.id : 'reply:' + (++this.messages);
        this.items.set(itemId, { itemId, type: 'agent_message', title: oneLine(b.text, 100), status: 'completed',
          result: { preview: b.text, truncated: false, isError: false } });
        this.lastMessage = { text: b.text, turn: e.turnId, id: itemId };
      }
      this.words = b.text;
      this.latest = oneLine(b.text, 160);
      return true;
    }
    if (b.t === 'turn.completed') {
      this.ended = true;
      return true;
    }
    return false;
  }
}

// ---- Claude Code: where a subagent's record is ----

export const claudeSubagentsDir = (transcript: string) => join(transcript.replace(/\.jsonl$/, ''), 'subagents');

interface ClaudeMeta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  requestShape?: string;
  finished?: boolean;
  workflowPhase?: string;
  model?: string;
  pickedEffortModel?: string;
}

const metaCache = new Map<string, { mtime: number; meta: ClaudeMeta | undefined }>();

function readMeta(path: string): ClaudeMeta | undefined {
  let mtime: number;
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > 64 * 1024) return undefined;
    mtime = st.mtimeMs;
  } catch {
    return undefined;
  }
  const hit = metaCache.get(path);
  if (hit && hit.mtime === mtime) return hit.meta;
  let meta: ClaudeMeta | undefined;
  try {
    meta = JSON.parse(readFileSync(path, 'utf8')) as ClaudeMeta;
    if (typeof meta?.toolUseId === 'string') meta.toolUseId = taskItemId(meta.toolUseId);
  } catch {
    meta = undefined;
  }
  metaCache.set(path, { mtime, meta });
  if (metaCache.size > 8192) metaCache.delete(metaCache.keys().next().value!);
  return meta;
}

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** The record of the subagent a Claude Code call (`toolUseId`) launched, in the session's subagents directory. */
export function claudeAgentByCall(transcript: string, toolUseId: string): { path: string; meta: ClaudeMeta } | undefined {
  const key = taskItemId(toolUseId);
  const dir = claudeSubagentsDir(transcript);
  for (const n of list(dir)) {
    if (!n.startsWith('agent-') || !n.endsWith('.meta.json')) continue;
    const meta = readMeta(join(dir, n));
    if (meta?.toolUseId !== key) continue;
    const path = join(dir, n.replace(/\.meta\.json$/, '.jsonl'));
    if (existsSync(path)) return { path, meta };
  }
  return undefined;
}

/** The record of agent `agentId` anywhere in the session's subagents directory (its workflows' included). */
export function claudeAgentById(transcript: string, agentId: string): { path: string; meta: ClaudeMeta | undefined } | undefined {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(agentId)) return undefined;
  const dir = claudeSubagentsDir(transcript);
  const own = join(dir, `agent-${agentId}.jsonl`);
  if (existsSync(own)) return { path: own, meta: readMeta(join(dir, `agent-${agentId}.meta.json`)) };
  for (const run of list(join(dir, 'workflows'))) {
    const p = join(dir, 'workflows', run, `agent-${agentId}.jsonl`);
    if (existsSync(p)) return { path: p, meta: readMeta(join(dir, 'workflows', run, `agent-${agentId}.meta.json`)) };
  }
  return undefined;
}

/** A workflow run's directory, by its run id. */
export function claudeWorkflowDir(transcript: string, runId: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId)) return undefined;
  const dir = join(claudeSubagentsDir(transcript), 'workflows', runId);
  return existsSync(dir) ? dir : undefined;
}

/** What the session's transcript says a call returned (`toolUseResult`), searched by the call's id. */
async function claudeCallResult(transcript: string, toolUseId: string): Promise<Line | undefined> {
  const key = taskItemId(toolUseId);
  const compact = /^item-[0-9a-f]{64}$/.test(key);
  const stream = createReadStream(transcript, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.includes('toolUseResult') || (!compact && !line.includes(key))) continue;
      try {
        const v = JSON.parse(line) as Line;
        if (v.type !== 'user') continue;
        const blocks = Array.isArray(v.message?.content) ? (v.message.content as Line[]) : [];
        if (blocks.some((b) => b?.type === 'tool_result' && typeof b.tool_use_id === 'string' && taskItemId(b.tool_use_id) === key) &&
            v.toolUseResult && typeof v.toolUseResult === 'object') return v.toolUseResult as Line;
      } catch {}
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return undefined;
}

/** A workflow's current attempts in start order. Some older runs record only metadata. */
export function claudeWorkflow(dir: string) {
  const { rows, replaced } = workflowEntries(dir);
  const byId = new Map(rows.map(a => [a.agentId, { ...a }]));
  for (const name of list(dir)) {
    const id = /^agent-([a-zA-Z0-9_-]{1,128})\.meta\.json$/.exec(name)?.[1];
    if (!id || replaced.has(id)) continue;
    const entry = byId.get(id) ?? { agentId: id };
    const meta = readMeta(join(dir, name));
    if (!entry.label && typeof meta?.description === 'string') entry.label = meta.description;
    if (!entry.phase && typeof meta?.workflowPhase === 'string') entry.phase = meta.workflowPhase;
    if (entry.result === undefined && meta?.finished === true) entry.result = '';
    byId.set(id, entry);
  }
  const workflow = workflowState(dir);
  return { agents: [...byId.values()], ended: workflow.status !== 'running', workflow };
}

/** One workflow agent as a `subagent` item (`subagent:<agent id>`, its own children read by that id). */
function workflowAgentItem(dir: string, a: WorkflowAgent, ended: boolean): ItemSummary {
  const meta = readMeta(join(dir, `agent-${a.agentId}.meta.json`));
  let stale = false;
  try {
    stale = Date.now() - statSync(join(dir, `agent-${a.agentId}.jsonl`)).mtimeMs > SUBAGENT_STALL_MS;
  } catch {}
  const done = a.result !== undefined || meta?.finished === true;
  const label = a.label ?? meta?.description ?? a.agentId;
  const detail: ItemDetail = {
    kind: 'subagent',
    agentType: meta?.agentType ?? 'workflow agent',
    agentId: a.agentId,
    description: oneLine(label, 1000),
    ...(a.phase ? { phase: oneLine(a.phase, 256) } : {}),
    ...(a.attempt ? { attempt: a.attempt } : {}),
    ...(meta?.pickedEffortModel ?? meta?.model ? { model: (meta?.pickedEffortModel ?? meta?.model)! } : {}),
    ...(a.result ? { report: clipText(a.result, REPORT_CLIP) } : {}),
  };
  return {
    itemId: `subagent:${a.agentId}`,
    type: 'subagent',
    title: oneLine(label, 200),
    status: a.failed ? 'failed' : done ? 'completed' : ended || stale ? 'skipped' : 'running',
    detail,
    ...(a.result ? { result: { preview: oneLine(a.result, 400), truncated: a.result.length > 400, isError: !!a.failed } } : {}),
  };
}

// ---- On demand: a subagent's own conversation ----

/** How to find another conversation's record on this machine (a Codex child thread's rollout, an agy child's transcript). */
export type FindTranscript = (nativeId: string, kind: ObservedKind) => string | undefined;

/**
 * The children of item `itemId` of the session whose transcript is `transcript` (feature
 * `session.item.children`): a subagent's own items, words and whether it still runs; a workflow's
 * agents as `subagent` items. `agentId`: the child conversation's id when the caller knows it.
 */
export async function readItemChildren(
  kind: ObservedKind,
  transcript: string,
  itemId: string,
  find: FindTranscript,
  agentId?: string,
  includeMessages = false,
): Promise<NativeItemChildren> {
  if (openCodeStore(kind) || kind === 'gemini') {
    const session = openCodeStore(kind) ? dbSession(transcript) : undefined;
    const gemini = kind === 'gemini' ? await geminiChildRecords(transcript, itemId) : undefined;
    if (!session && !gemini) return { found: false, items: [] };
    const key = gemini?.key ?? fileKeyOf(session!, transcript);
    // Resolve the call only through the bound parent's jobs and direct children.
    const matches = (call: string) => itemId === 'n:' + key + ':' + digest(':' + call);
    const { rows } = gemini ?? openCodeRows(transcript, 0, matches);
    const parser = new NativeParser(key);
    const children = new Map<string, ItemSummary>();
    let words: string | undefined;
    let running: boolean | undefined;
    for (const r of rows) {
      if (r.source && !matches(r.source)) continue;
      if (!r.source && (!r.call || !matches(r.call))) continue;
      if (!r.source) running = r.status === 'running';
      else for (const e of parser.line(r)) {
        if (e.parentItemId !== itemId || (e.body.t !== 'item.completed' && e.body.t !== 'item.started')) continue;
        const item = e.body.item;
        if (item.type === 'agent_message') words = item.result?.preview;
        if (!includeMessages && (item.type === 'user_message' || item.type === 'agent_message')) continue;
        children.set(item.itemId, item);
      }
    }
    return { found: running !== undefined, items: [...children.values()].flatMap(partsOf),
      ...(running !== undefined ? { running } : {}), ...(words ? { words } : {}) };
  }
  if (nativeKind(kind)) return { found: false, items: [] };
  if (kind === 'claude-code') {
    const read = async (rec: { path: string; meta?: ClaudeMeta }) => {
      const page = readChild(kind, rec.path, rec.meta?.finished === true, includeMessages);
      if (page.running) return page;
      const outcome = await claudeTaskOutcome(transcript, rec.meta?.toolUseId ?? itemId).catch(() => undefined);
      return outcome ? { ...page, outcome } : page;
    };
    const byAgent = itemId.startsWith('subagent:') ? claudeAgentById(transcript, itemId.slice('subagent:'.length)) : undefined;
    const rec = byAgent ?? claudeAgentByCall(transcript, itemId) ?? (agentId ? claudeAgentById(transcript, agentId) : undefined);
    if (rec) return read(rec);
    const r = await claudeCallResult(transcript, itemId);
    const runId = typeof r?.runId === 'string' ? r.runId : undefined;
    const dir = runId ? claudeWorkflowDir(transcript, runId) : undefined;
    if (dir) {
      const wf = claudeWorkflow(dir);
      return { found: true, items: wf.agents.map((a) => workflowAgentItem(dir, a, wf.ended)), workflow: wf.workflow, running: !wf.ended };
    }
    const agent = typeof r?.agentId === 'string' ? claudeAgentById(transcript, r.agentId) : undefined;
    if (agent) return read(agent);
    return { found: false, items: [] };
  }
  const child = agentId ?? (await childIdOf(kind, transcript, itemId));
  const path = child ? find(child, kind) : undefined;
  if (!path) return { found: false, items: [] };
  return readChild(kind, path, false, includeMessages);
}

// Consecutive pages and a running panel's refresh need only one parse per file revision.
type ReadPage = { revision: string; items: ItemSummary[]; words?: string; ended: boolean; lastAt: number };
const recent = new Map<string, ReadPage>();
function readChild(kind: ObservedKind, path: string, finished: boolean, includeMessages: boolean): NativeItemChildren {
  const key = JSON.stringify([kind, path, includeMessages]);
  const st = statSync(path);
  const revision = [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
  let page = recent.get(key);
  if (!page || page.revision !== revision) {
    const c = new ChildRead(kind, path, includeMessages);
    c.poll();
    const items = includeMessages ? [...c.items.values()].flatMap(partsOf) : [...c.items.values()];
    page = { revision, items, words: c.words, ended: c.ended, lastAt: c.lastAt };
    if (st.size <= 4_000_000) {
      if (recent.size >= 8) recent.delete(recent.keys().next().value!);
      recent.set(key, page);
    }
  }
  const running = !finished && !page.ended && Date.now() - page.lastAt < SUBAGENT_STALL_MS;
  return { found: true, items: page.items, ...(page.words ? { words: page.words } : {}), running };
}

// A long transcript message can span many wire frames. The client can join
// adjacent fragments after paging without clipping or duplicating the text.
function partsOf(item: ItemSummary): ItemSummary[] {
  if (item.type !== 'user_message' && item.type !== 'agent_message') return [item];
  const body = item.type === 'user_message' ? item.inputSummary : item.result?.preview;
  if (!body || body.length <= 8192) return [item];
  const out: ItemSummary[] = [];
  for (let start = 0; start < body.length;) {
    let end = Math.min(start + 8192, body.length);
    if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1]!)) end--;
    const text = body.slice(start, end);
    out.push({ ...item, itemId: start ? item.itemId + ':part:' + start : item.itemId,
      ...(start ? { continuationOf: item.itemId } : {}),
      ...(item.type === 'user_message' ? { inputSummary: text } : { result: { preview: text, truncated: false, isError: false } }) });
    start = end;
  }
  return out;
}

/** The child conversation a Codex or agy subagent item names (its `agentId`), read back from the session's record. */
async function childIdOf(kind: ObservedKind, transcript: string, itemId: string): Promise<string | undefined> {
  if (kind !== 'codex') return undefined;
  const stream = createReadStream(transcript, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.includes(itemId)) continue;
      try {
        const v = JSON.parse(line) as Line;
        const item = v.payload?.item as Line | undefined;
        if (v.type !== 'event_msg' || item?.id !== itemId) continue;
        const receivers = Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [];
        const id = item.agent_thread_id ?? item.new_thread_id ?? receivers[0];
        if (typeof id === 'string') return id;
      } catch {}
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return undefined;
}

// ---- Live: what a running subagent is doing now ----

interface Watched {
  item: ItemSummary;
  turnId?: string;
  startedAt: number;
  child?: ChildRead;
  workflow?: string;
  lastSent?: string;
  sentAt: number;
  /** When it was last looked for and found nothing yet. */
  lookedAt: number;
}

export interface SubagentWatchOptions {
  kind: ObservedKind;
  /** The session's transcript. */
  transcript: () => string;
  find: FindTranscript;
  /** Hands events on (passing ones: `item.progress`; durable: a background run's end the harness does not write itself). */
  emit: (events: HarnessEvent[]) => void;
  now?: () => number;
}

/**
 * The subagents of one session while they run: it follows each running subagent item the session's
 * events show (a call still open, or a background run its item says runs) and says what it does
 * (`item.progress`: its latest step, its calls so far, how long it has run), at most once a second
 * each. A background run whose harness writes no end of its own into the session (Codex, agy) ends
 * here, when its own record ends: its item again, `run` ended, with what it said last.
 */
export class SubagentWatch {
  private readonly running = new Map<string, Watched>();
  private readonly now: () => number;

  constructor(private readonly o: SubagentWatchOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Each event the session emits (replayed ones too): what runs and what ended. */
  saw(e: HarnessEvent): void {
    const b = e.body;
    if (b.t !== 'item.started' && b.t !== 'item.completed') return;
    if (e.parentItemId !== undefined) return;
    const it = b.item;
    if (it.type !== 'subagent') return;
    const d = it.detail?.kind === 'subagent' ? (it.detail as { background?: true; run?: string }) : undefined;
    const runs = it.status === 'running' || (d?.background === true && d.run === 'running');
    if (!runs) {
      this.running.delete(it.itemId);
      return;
    }
    const was = this.running.get(it.itemId);
    if (was) {
      was.item = it;
      return;
    }
    this.running.set(it.itemId, { item: it, ...(e.turnId ? { turnId: e.turnId } : {}), startedAt: e.ts || this.now(), sentAt: 0, lookedAt: 0 });
  }

  get size(): number {
    return this.running.size;
  }

  poll(): void {
    if (!this.running.size) return;
    const now = this.now();
    const out: HarnessEvent[] = [];
    for (const [id, w] of this.running) {
      if (now - w.sentAt < WATCH_EVERY_MS) continue;
      if (!w.child && !w.workflow) {
        if (now - w.lookedAt < 3000) continue;
        w.lookedAt = now;
        this.locate(id, w);
        if (!w.child && !w.workflow) {
          if (now - w.startedAt > SUBAGENT_STALL_MS) this.running.delete(id);
          continue;
        }
      }
      const progress = w.workflow ? this.workflowProgress(w) : this.childProgress(w);
      if (!progress) continue;
      if (progress.stale) {
        this.running.delete(id);
        continue;
      }
      if (progress.ended && (w.workflow || (w.child && this.o.kind !== 'claude-code')) && (w.item.detail as { background?: true } | undefined)?.background) {
        out.push(this.endedEvent(w, progress.words, progress.outcome));
        this.running.delete(id);
        continue;
      }
      const sig = `${progress.text ?? ''}|${progress.steps}`;
      const elapsedMs = Math.max(0, now - (w.child?.startedAt ?? w.startedAt));
      if (sig === w.lastSent && now - w.sentAt < 5000) continue;
      w.lastSent = sig;
      w.sentAt = now;
      out.push({
        ts: now,
        ...(w.turnId ? { turnId: w.turnId } : {}),
        itemId: id,
        level: 'detail',
        audience: 'commentary',
        durability: 'ephemeral',
        body: { t: 'item.progress', itemId: id, ...(progress.text ? { text: progress.text } : {}), elapsedMs, steps: progress.steps },
      });
    }
    if (out.length) this.o.emit(out);
  }

  private locate(id: string, w: Watched): void {
    const transcript = this.o.transcript();
    const d = w.item.detail?.kind === 'subagent' ? (w.item.detail as { agentId?: string; agentType?: string }) : undefined;
    if (this.o.kind === 'claude-code') {
      if (d?.agentType === 'workflow' && d.agentId) {
        const dir = claudeWorkflowDir(transcript, d.agentId);
        if (dir) w.workflow = dir;
        return;
      }
      const rec = claudeAgentByCall(transcript, id) ?? (d?.agentId ? claudeAgentById(transcript, d.agentId) : undefined);
      if (rec) w.child = new ChildRead('claude-code', rec.path);
      return;
    }
    const path = d?.agentId ? this.o.find(d.agentId, this.o.kind) : undefined;
    if (path) w.child = new ChildRead(this.o.kind, path);
  }

  private childProgress(w: Watched): ChildProgress {
    const c = w.child!;
    c.poll();
    const stale = this.now() - c.lastAt > SUBAGENT_STALL_MS;
    return { ...(c.latest ? { text: c.latest } : {}), steps: c.steps, ended: c.ended, stale, ...(c.words ? { words: c.words } : {}) };
  }

  private workflowProgress(w: Watched): ChildProgress {
    const wf = claudeWorkflow(w.workflow!);
    const started = wf.agents;
    const done = wf.agents.filter((a) => a.result !== undefined).length;
    const latest = [...started].reverse().find((a) => a.result === undefined) ?? started.at(-1);
    const text = latest ? `${latest.label ?? latest.agentId}${latest.phase ? ` · ${latest.phase}` : ''} (${done}/${started.length})` : undefined;
    const outcome = wf.workflow.status;
    return { ...(text ? { text } : {}), steps: started.length, ended: wf.ended, stale: false,
      words: wf.workflow.error || wf.workflow.summary, outcome: outcome === 'running' ? undefined : outcome };
  }

  /** A background run's end its harness did not write into the session: the item again, ended, with its last words. */
  private endedEvent(w: Watched, words: string | undefined, outcome: 'completed' | 'failed' | 'killed' = 'completed'): HarnessEvent {
    const d = (w.item.detail ?? { kind: 'subagent' }) as Record<string, unknown>;
    const report = words?.trim();
    const item: ItemSummary = {
      ...w.item,
      status: outcome === 'failed' ? 'failed' : 'completed',
      detail: { ...d, kind: 'subagent', background: true, run: outcome, ...(report ? { report: clipText(report, REPORT_CLIP) } : {}) } as ItemDetail,
      ...(report ? { result: { preview: oneLine(report, 400), truncated: report.length > 400, isError: outcome === 'failed' } } : {}),
      ...(report && report.length > 400 ? { full: { ...(w.item.full ?? {}), result: Buffer.byteLength(report, 'utf8') } } : {}),
    };
    return {
      ts: this.now(),
      ...(w.turnId ? { turnId: w.turnId } : {}),
      itemId: w.item.itemId,
      level: 'detail',
      audience: 'commentary',
      durability: 'durable',
      body: { t: 'item.completed', item },
    };
  }
}
