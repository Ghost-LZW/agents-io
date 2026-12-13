import { commandExecution, type ItemDetail, type ItemSummary, type SessionTask } from '@agents-io/protocol';

type Observation = { agentId: string; state: Exclude<SessionTask['state'], 'lost'> };

function agentState(status: unknown): Observation['state'] | undefined {
  switch (status) {
    case 'started': case 'pendingInit': case 'pending_init': case 'running': return 'running';
    case 'completed': case 'shutdown': return 'exited';
    case 'interrupted': return 'killed';
    case 'errored': case 'failed': case 'not_found': case 'notFound': return 'failed';
    default: return undefined;
  }
}

/** Both app-server and rollout spellings. A control call is not itself another agent. */
export function codexAgentUpdates(item: Record<string, unknown>): ItemDetail | undefined {
  const updates: Observation[] = [];
  const agentId = item.agentThreadId ?? item.agent_thread_id;
  const activity = item.kind ?? item.event;
  if (item.type === 'subAgentActivity' || item.type === 'SubAgentActivity') {
    if (activity === 'started' || activity === undefined) return undefined;
    const state = agentState(activity);
    if (state && typeof agentId === 'string' && agentId.length > 0 && agentId.length <= 256) updates.push({ agentId, state });
  } else {
    const tool = item.tool;
    if (tool === 'spawnAgent' || tool === 'spawn_agent') return undefined;
    const states = item.agentsStates ?? item.agents_states;
    if (states && typeof states === 'object' && !Array.isArray(states)) {
      for (const [id, value] of Object.entries(states)) {
        const state = agentState(value?.status);
        if (state && id && id.length <= 256) updates.push({ agentId: id, state });
        if (updates.length === 64) break;
      }
    }
  }
  return { kind: 'subagent', updates };
}

/** Rust serializes duration as seconds and nanoseconds. The app-server sends milliseconds. */
export function codexExecution(item: Record<string, unknown>): ItemSummary['execution'] {
  const exitCode = item.exitCode ?? item.exit_code;
  const duration = item.duration as { secs?: unknown; nanos?: unknown } | undefined;
  const elapsed = item.durationMs ?? item.duration_ms ?? (typeof duration?.secs === 'number' && typeof duration.nanos === 'number'
    ? duration.secs * 1000 + duration.nanos / 1_000_000 : undefined);
  return commandExecution({ exitCode, durationMs: elapsed });
}
