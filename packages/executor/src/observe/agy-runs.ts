import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { commandExecution, type ItemSummary } from '@agents-io/protocol';

type Outcome = 'completed' | 'failed' | 'killed';
type Signal = { exact?: boolean; task?: string; child?: string; restart?: 'all' | 'jobs'; outcome: Outcome; summary?: string };
type Entry = { task: string; turnId?: string; item: ItemSummary; at: number };
type Emit = (item: ItemSummary, turnId?: string) => void;

// Only native GENERIC job records and SYSTEM_MESSAGE notifications carry these envelopes.
// A pasted quotation, an assistant's text or a command printing a task id is never a lifecycle event.
const START = /^Tool is running as a background task with task id:\s*((?:[\w.-]+\/)?task-\d+)\s*$/i;
const CHILD = /^Subagent conversationId:\s*([\w.-]{1,256})\s*$/im;

const SYSTEM_HEADER = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n';

// Only a just-finished command in a live pane can reach this check. Native AGY
// shortens the middle of long results, even when the notification is intact.
// Verify the adjacent full record locally. Never project its hidden text.
export function completeAgyNotice(record: Record<string, unknown>, path?: string): boolean {
  const { content, truncated_fields: cut, ...meta } = record;
  if (typeof content !== 'string') return false;
  const marker = /\n<truncated ([1-9]\d*) bytes>\n/.exec(content);
  if (cut === undefined || (Array.isArray(cut) && !cut.length)) return !marker;
  if (!path || basename(path) !== 'transcript.jsonl' || !marker || !Array.isArray(cut) ||
      cut.length !== 1 || cut[0] !== 'content' || typeof meta.created_at !== 'string' ||
      !Number.isFinite(Date.parse(meta.created_at)) || !Number.isSafeInteger(meta.step_index)) return false;
  const head = content.slice(0, marker.index);
  const tail = content.slice(marker.index + marker[0].length);
  if (!head || !tail || tail.includes('<truncated ')) return false;
  try {
    const fd = openSync(join(dirname(path), 'transcript_full.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !stat.size) return false;
      // This step is at the growing end. Never scan an entire long conversation
      // synchronously on the executor. Ignore a partial line at either edge.
      const buf = Buffer.alloc(Math.min(stat.size, 1024 * 1024));
      const offset = stat.size - buf.length;
      if (readSync(fd, buf, 0, buf.length, offset) !== buf.length) return false;
      const start = offset ? buf.indexOf(10) + 1 : 0;
      const end = buf.lastIndexOf(10);
      if ((offset && !start) || end <= start) return false;
      let matched = false;
      for (const line of new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(start, end)).split('\n')) {
        if (!line) continue;
        const step = JSON.parse(line);
        if (step.step_index !== meta.step_index) continue;
        const { content: full, ...other } = step;
        if (matched || !isDeepStrictEqual(meta, other) || typeof full !== 'string' ||
            !full.startsWith(head) || !full.endsWith(tail) ||
            Buffer.byteLength(full) !== Buffer.byteLength(head) + Number(marker[1]) + Buffer.byteLength(tail) ||
            !notification(full, meta.source, meta.status)?.exact) return false;
        matched = true;
      }
      return matched;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

const TASK_MESSAGE = /^\[Message\] timestamp=(?<time>\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) sender=(?<task>(?:[\w.-]+\/)?task-\d+) priority=MESSAGE_PRIORITY_HIGH content=Task id "\k<task>" finished with result:\n(?<summary>[\s\S]*?)\n<\/SYSTEM_MESSAGE>$/;

function notification(content: string, source: unknown, status: unknown): Signal | undefined {
  if (source !== undefined && source !== 'SYSTEM') return;
  const text = content.trim().replace(/\r\n/g, '\n');
  // Only the native system envelope can speak as a task. Its sender must
  // repeat the payload id exactly, and notice() matches that raw id to a launch.
  if (text.startsWith(SYSTEM_HEADER)) {
    if (source !== 'SYSTEM' || status !== 'DONE') return;
    const message = TASK_MESSAGE.exec(text.slice(SYSTEM_HEADER.length))?.groups;
    if (message && Number.isFinite(Date.parse(message.time!))) {
      // A second envelope inside the result is ambiguous for attribution.
      const exact = !/<\/?SYSTEM_MESSAGE>|^\[Message\]/m.test(message.summary ?? '');
      return { exact, task: message.task, outcome: 'completed', summary: message.summary };
    }
    return;
  }
  const body = text.replace(/^(?:The following is a <SYSTEM_MESSAGE> not actually sent by the user\.\s*)?<SYSTEM_MESSAGE>\s*/i, '').replace(/\s*<\/SYSTEM_MESSAGE>$/i, '');
  const message = /^\[Message\]\s+timestamp=\S+\s+sender=system\s+priority=\S+\s+content=([\s\S]*)$/.exec(body);
  const legacy = /^\[Message\]\s+taskId=(\S+)\s+message=([\s\S]*)$/.exec(body);
  const payload = (message?.[1] ?? legacy?.[2] ?? body).replace(/^\[Notice\]\s*/, '');
  const end = /^Task id "((?:[\w.-]+\/)?task-\d+)" (?:was )?(finished|failed|cancelled|canceled|stopped|killed)\b(?: with result:\s*([\s\S]*))?/i.exec(payload);
  if (end && (!legacy || legacy[1] === end[1])) {
    const action = end[2]!.toLowerCase();
    return { task: end[1], outcome: action === 'finished' ? 'completed' : action === 'failed' ? 'failed' : 'killed', summary: end[3] };
  }
  const idle = /^Subagent ([\w.-]{1,256}) has gone idle\b/i.exec(payload);
  if (idle) return { child: idle[1], outcome: 'completed' };
  const restart = /^All your (subagents and )?background tasks have been stopped due to server restart\b/i.exec(payload);
  if (restart) return { restart: restart[1] ? 'all' : 'jobs', outcome: 'killed' };
}

/** Track execution independently of the planner turn. Both a rewritten GENERIC step and a
 * later system message may finish the same task. The first authoritative result settles it. */
export class AgyRuns {
  private readonly jobs = new Map<number, Entry>();
  private readonly ended = new Set<number>();

  start(step: number, content: string, item: ItemSummary, turnId: string | undefined, at: number, emit: Emit): boolean {
    if (item.type !== 'command' && item.type !== 'subagent') return false;
    const task = START.exec(content.split('\n', 1)[0]!.trim())?.[1];
    if (!task || task.length > 128) return false;
    const agentId = CHILD.exec(content)?.[1];
    const detail = item.detail?.kind === 'subagent' ? item.detail : undefined;
    // START excludes colons, so replacing the optional slash is lossless
    // within the protocol's activity alphabet and 128-character limit.
    const launch: ItemSummary = {
      ...item, status: 'completed',
      ...(item.type === 'command'
        ? { execution: { jobId: task.replace('/', ':'), background: true, run: 'running' } as const }
        : { detail: { ...detail, kind: 'subagent', background: true, run: 'running', ...(agentId ? { agentId } : {}) } as const }),
    };
    this.jobs.set(step, { task, at, item: launch, turnId });
    emit(launch, turnId);
    return true;
  }

  /** True if a live or recent job owns this step, even when the record is a duplicate. */
  update(step: number, end: Outcome | undefined, at: number, emit: Emit, text: string, raw: unknown): boolean {
    if (this.ended.has(step)) return true;
    const job = this.jobs.get(step);
    if (!job) return false;
    if (end) this.finish(step, job, end, at, emit, text, raw);
    return true;
  }

  notice(record: { content?: unknown; source?: unknown; status?: unknown }, at: number, emit: Emit): boolean | undefined {
    if (!this.jobs.size || typeof record.content !== 'string') return;
    const signal = notification(record.content, record.source, record.status);
    if (!signal) return;
    for (const [step, job] of this.jobs) {
      const detail = job.item.detail?.kind === 'subagent' ? job.item.detail : undefined;
      if (signal.restart === 'jobs' && detail && detail.agentType !== 'workflow') continue;
      if (!signal.restart && signal.task !== job.task && (!signal.child || signal.child !== detail?.agentId)) continue;
      this.finish(step, job, signal.outcome, at, emit, signal.summary);
    }
    return signal.exact;
  }

  private finish(step: number, job: Entry, run: Outcome, at: number, emit: Emit, text?: string, raw?: unknown): void {
    this.jobs.delete(step);
    this.ended.add(step);
    if (this.ended.size > 512) this.ended.delete(this.ended.values().next().value!);
    const ms = Math.max(0, at - job.at);
    const summary = text?.trim();
    const result = summary ? { preview: summary.slice(0, 400), truncated: summary.length > 400, isError: run !== 'completed' } : undefined;
    const d = job.item.detail;
    const item: ItemSummary = { ...job.item, status: run === 'completed' ? 'completed' : 'failed', ...(result ? { result } : {}) };
    if (d?.kind === 'subagent') {
      item.detail = { ...d, run, stats: { ...d.stats, durationMs: ms },
        ...(summary ? { report: { text: summary.slice(0, 4000), ...(summary.length > 4000 ? { cut: true, bytes: Buffer.byteLength(summary) } : {}) } } : {}) };
    } else item.execution = { ...item.execution, run, durationMs: ms, ...commandExecution(raw) };
    emit(item, job.turnId);
  }
}
