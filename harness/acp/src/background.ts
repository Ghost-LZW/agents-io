// ACP can finish a tool call before the process it started exits. Keep the native job
// and launch identities together, including for events delivered between two prompts.
import type { ItemSummary } from '@agents-io/protocol';
import { AcpItemBodies } from './item-bodies.js';
import { clip } from './map.js';
import { isOpenCode, natural, obj, str, type Fields } from './dialects.js';

type Execution = NonNullable<ItemSummary['execution']>;
type Run = NonNullable<Execution['run']>;
type Job = { item: ItemSummary; turnId?: string; launch: object };
type Change = { id: string; call?: string; command?: string; output?: string; run: Run; exitCode?: number; durationMs?: number };

function jobId(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() && v.length <= 128 ? v : undefined;
}

function change(data: Fields, action?: 'start' | 'end' | 'stop'): Change | undefined {
  const id = jobId(data.task_id ?? data.shellID);
  if (!id) return;
  const state = str(data.status ?? data.outcome);
  const code = data.exit_code ?? data.exit;
  const exitCode = typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined;
  const run = action === 'stop' || data.killed === true || data.explicitly_killed === true ||
    ['cancelled', 'killed', 'stopped'].includes(state ?? '') ? 'killed'
    : action === 'start' || state === 'running' ? 'running'
    : str(data.error) || data.signal != null || (exitCode !== undefined && exitCode !== 0) ||
      ['failed', 'timeout', 'error'].includes(state ?? '') ? 'failed'
    : action === 'end' || exitCode !== undefined || ['completed', 'done', 'exited'].includes(state ?? '') ? 'completed' : undefined;
  if (!run) return;
  return { id, run, call: jobId(data.tool_call_id), exitCode, durationMs: natural(data.duration_ms),
    command: str(data.command) ?? str(data.display_command) ?? str(data.description),
    output: str(data.error) ?? str(data.output) ?? str(data.summary) };
}

export class BackgroundJobs {
  private jobs = new Map<string, Job>();
  constructor(private readonly emit: (item: ItemSummary, turnId?: string) => void, private bodies = new AcpItemBodies()) {}
  reset(): void { this.jobs.clear(); }

  target(itemId: string, turnId?: string) {
    const hits = [...this.jobs].filter(([, job]) => job.item.itemId === itemId && job.item.execution?.run === 'running' &&
      (!turnId || job.turnId === turnId));
    if (hits.length !== 1) return;
    const [id, job] = hits[0]!;
    return { id, launch: job.launch, finish: (run: Run) => {
      if (this.jobs.get(id)?.launch === job.launch) this.record({ id, run }, job.turnId);
    } };
  }

  notification(u: Fields, turnId?: string): boolean {
    const started = u.sessionUpdate === 'task_backgrounded';
    if (!started && u.sessionUpdate !== 'task_completed') return false;
    const data = started ? u : obj(u.task_snapshot);
    const next = data && change(data, started ? 'start' : 'end');
    if (next) this.record(next, turnId);
    return true;
  }

  /** Return the launch with execution facts attached. Status calls update the original item. */
  tool(provider: string, item: ItemSummary, raw: unknown, turnId: string): ItemSummary {
    const data = obj(raw);
    if (!data) return item;
    let next: Change | undefined;
    if (isOpenCode(provider)) {
      const shell = obj(data.metadata);
      if (shell) next = change(shell);
    } else if (provider === 'grok') {
      if (data.type === 'BackgroundTaskStarted') next = change(data, 'start');
      if (data.type === 'TaskOutput' || data.type === 'KillTask') {
        const results = obj(data.MultiResult)?.results;
        for (const entry of Array.isArray(results) ? results : [data.Result]) {
          const record = obj(entry);
          const update = record && change(record, data.type === 'KillTask' && item.status !== 'failed' ? 'stop' : undefined);
          if (update && this.jobs.has(update.id)) this.record(update, turnId);
        }
      }
    }
    if (!next) return item;
    const original = this.jobs.get(next.id);
    const launch = original?.item.itemId === item.itemId || (!original && next.run === 'running');
    if (!launch) {
      if (original) this.record(next, turnId);
      return item;
    }
    return this.record(next, turnId, item) ?? item;
  }

  private record(next: Change, turnId?: string, launch?: ItemSummary): ItemSummary | undefined {
    const old = this.jobs.get(next.id);
    if (!old && !launch && next.run !== 'running' && !next.call) return;
    // A second delivery of the launch or its result cannot revive a completed job.
    if (old && old.item.execution?.run !== 'running') return launch ? old.item : undefined;
    const source = launch ?? old?.item;
    const itemId = source?.itemId ?? next.call ?? 'job-' + next.id;
    const execution: Execution = { ...source?.execution, jobId: next.id, background: true, run: next.run };
    if (next.exitCode !== undefined) execution.exitCode = next.exitCode;
    if (next.durationMs !== undefined) execution.durationMs = next.durationMs;
    const bad = next.run === 'failed' || next.run === 'killed';
    const body = this.bodies.read(itemId);
    const command = body?.input ?? next.command ?? source?.inputSummary;
    const item = this.bodies.describe({ ...source, itemId, type: 'command', title: source?.title ?? 'Command',
      status: bad ? 'failed' : 'completed', execution,
      ...(command ? {inputSummary:clip(command)} : {}) }, command, next.output ?? body?.result);
    const bound = old?.turnId ?? turnId;
    this.jobs.set(next.id, { item, turnId: bound, launch: old?.launch ?? {} });
    if (!launch && (!old || old.item.execution?.run !== next.run || old.item.result?.preview !== item.result?.preview)) this.emit(item, bound);
    if (this.jobs.size > 256) {
      for (const [key, job] of this.jobs) if (job.item.execution?.run !== 'running') { this.jobs.delete(key); break; }
    }
    return item;
  }
}
