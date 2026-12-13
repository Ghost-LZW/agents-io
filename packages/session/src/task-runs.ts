import { createHash } from 'node:crypto';
import type { SessionEvent, SessionInfo, SessionTask, SessionTaskSnapshot } from '@agents-io/protocol';
import type { SessionSnapshot } from './log.js';

// Keep the hot snapshot small. A finished run must never evict an open one.
const LIVE_LIMIT = 256;
const FINISHED_LIMIT = 24;

export interface TaskRuns {
  revision: number;
  items: SessionTask[];
  partial?: true;
}

function idOf(itemId: string): string {
  return itemId.length <= 128 ? itemId : 'item-' + createHash('sha256').update(itemId).digest('hex');
}

function store(s: SessionSnapshot, e: SessionEvent, items: SessionTask[]): void {
  let live = 0;
  let ended = 0;
  const kept = items.filter(task => task.state === 'running' ? ++live <= LIVE_LIMIT : ++ended <= FINISHED_LIMIT);
  const partial = live > LIVE_LIMIT || s.taskRuns?.partial;
  s.taskRuns = { revision: e.seq, items: kept, ...(partial ? { partial: true } : {}) };
}

function closeOpen(s: SessionSnapshot, e: SessionEvent, all: boolean): void {
  const items = s.taskRuns?.items;
  if (!items) return;
  const ended = items.filter(task => task.state === 'running' && (all || !task.background));
  if (!ended.length) return;
  const stopped = e.body.t === 'turn.completed' && e.body.status === 'interrupted';
  const state = stopped ? 'killed' as const : 'lost' as const;
  const closed = new Set(ended);
  store(s, e, [...ended.map(task => ({ ...task, state, endedAt: e.ts })), ...items.filter(task => !closed.has(task))]);
}

/**
 * A call completing and its run ending are separate facts. Only a structured launch can
 * create a run. Later native observations (a wait may mention several threads) update
 * matching runs, never count the control call itself. No log reads on the list path.
 */
export function foldTaskRuns(s: SessionSnapshot, e: SessionEvent): void {
  const b = e.body;
  if (b.t === 'turn.completed' && (!s.turn || b.turnId === s.turn.turnId)) return closeOpen(s, e, false);
  if (b.t === 'notice' && b.code === 'session_ended') return closeOpen(s, e, true);
  if (b.t !== 'item.started' && b.t !== 'item.completed') return;
  if (e.visibility !== 'participants' || e.parentItemId || e.audience === 'internal' || e.level === 'debug') return;
  const item = b.item;
  const d = item.type === 'subagent' && item.detail?.kind === 'subagent' ? item.detail : undefined;
  const command = item.type === 'command' ? item.execution : undefined;
  if (item.type !== 'subagent' && !command?.background) return;
  const items = s.taskRuns?.items ?? [];
  if (d?.updates) {
    if (b.t !== 'item.completed' || !Array.isArray(d.updates) || !items.length) return;
    const byAgent = new Map<string, SessionTask['state']>();
    for (const u of d.updates.slice(0, 64)) {
      if (typeof u?.agentId === 'string' && ['running', 'failed', 'exited', 'killed'].includes(u.state)) byAgent.set(u.agentId, u.state);
    }
    let changed = false;
    const next = items.map(task => {
      const state = task.agentId && task.kind === 'subagent' ? byAgent.get(task.agentId) : undefined;
      if (!state || task.state === state) return task;
      changed = true;
      if (state === 'running') {
        const { endedAt: _end, stats: _stats, ...rest } = task;
        return { ...rest, state, background: true as const, startedAt: e.ts };
      }
      return { ...task, state, endedAt: e.ts };
    });
    if (changed) store(s, e, next);
    return;
  }
  if (typeof item.itemId !== 'string' || !item.itemId || item.itemId.length > 512) return;
  const kind = command ? 'command' : d?.agentType === 'workflow' ? 'workflow' : 'subagent';
  const agentId = typeof d?.agentId === 'string' && d.agentId.length <= 256 ? d.agentId : undefined;
  const agentType = typeof d?.agentType === 'string' ? d.agentType.slice(0, 200) : undefined;
  const model = typeof d?.model === 'string' ? d.model.slice(0, 200) : undefined;
  // The native activity can arrive between spawn start (no thread id yet) and its result.
  // Prefer the call's identity and collapse the placeholder created for the same native thread.
  const byItem = items.find(task => task.itemId === item.itemId);
  const byAgent = agentId ? items.find(task => task.kind === kind && task.agentId === agentId) : undefined;
  const prev = byItem ?? byAgent;
  const launched = b.t === 'item.completed' && (d?.background || command?.background);
  const run = d?.run ?? command?.run;
  const closedBeforeLaunch = launched && run === 'running' && byAgent && byAgent !== byItem && byAgent.state !== 'running' && byItem?.state === 'running' ? byAgent : undefined;
  const state: SessionTask['state'] = closedBeforeLaunch ? closedBeforeLaunch.state : b.t === 'item.started' ? 'running'
    : b.truncated ? 'lost'
    : run === 'killed' || item.status === 'declined' || item.status === 'skipped' ? 'killed'
    : item.status === 'failed' || run === 'failed' ? 'failed'
    : launched ? (run === 'running' ? 'running' : run === 'completed' ? 'exited' : 'lost')
    : 'exited';
  const resumed = prev && prev.state !== 'running' && state === 'running';
  const itemId = prev?.itemId ?? item.itemId;
  const task: SessionTask = {
    kind, itemId, taskId: idOf(itemId), state,
    startedAt: resumed ? e.ts : prev?.startedAt ?? e.ts,
    ...(state !== 'running' ? { endedAt: closedBeforeLaunch?.endedAt ?? e.ts } : {}),
    ...(launched ? { background: true } : {}),
    ...(agentId || prev?.agentId ? { agentId: agentId ?? prev?.agentId } : {}),
    ...(agentType || prev?.agentType ? { agentType: agentType ?? prev?.agentType } : {}),
    ...(model || prev?.model ? { model: model ?? prev?.model } : {}),
    ...(Number.isSafeInteger(command?.exitCode) ? { exitCode: command?.exitCode } : {}),
  };
  const count = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : undefined;
  const durationMs = count(d?.stats?.durationMs ?? command?.durationMs);
  const tokens = count(d?.stats?.tokens);
  const toolUses = count(d?.stats?.toolUses);
  if (durationMs !== undefined || tokens !== undefined || toolUses !== undefined) {
    task.stats = { ...(durationMs !== undefined ? { durationMs } : {}), ...(tokens !== undefined ? { tokens } : {}), ...(toolUses !== undefined ? { toolUses } : {}) };
  }
  store(s, e, [task, ...items.filter(t => t !== byItem && t !== byAgent)]);
}

export function taskCounts(runs: TaskRuns): NonNullable<SessionInfo['tasks']> {
  const counts = { running: 0, awaited: 0, subagent: 0, workflow: 0, command: 0, revision: runs.revision };
  for (const task of runs.items) {
    if (task.state !== 'running') continue;
    counts.running++;
    counts[task.kind]++;
    if (task.background && task.kind !== 'command') counts.awaited++;
  }
  return runs.partial ? { ...counts, partial: true } : counts;
}

export function taskSnapshot(snapshot: SessionSnapshot): SessionTaskSnapshot {
  const { seq, taskRuns } = snapshot;
  return { head: seq, tasks: taskRuns?.items ?? [], ...(taskRuns?.partial ? { partial: true } : {}) };
}
