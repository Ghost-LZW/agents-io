import type { HarnessEvent } from './events.js';

// The launch call succeeds while its background job is still running.
export function backgroundCallStatus(run: 'running' | 'completed' | 'failed' | 'killed') {
  return run === 'failed' || run === 'killed' ? 'failed' : 'completed';
}

export function backgroundRun(event: HarnessEvent) {
  const { body, itemId, turnId } = event;
  if (body.t !== 'item.completed' || event.parentItemId !== undefined || 'parentItemId' in body || 'turnId' in body) return;
  if (event.durability !== 'durable' || event.level !== 'detail' || event.audience !== 'commentary') return;
  if (typeof turnId !== 'string' || !turnId || turnId.length > 512 || typeof itemId !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(itemId)) return;
  const item = body.item;
  if (!item || item.itemId !== itemId || 'parentItemId' in item || 'turnId' in item) return;
  const d = item.type === 'subagent' && item.detail?.kind === 'subagent' ? item.detail : undefined;
  const command = item.type === 'command' ? item.execution : undefined;
  if ((!d?.background && !command?.background) || d?.updates) return;
  const kind = command ? 'command' : d?.agentType === 'workflow' ? 'workflow' : 'subagent';
  const agentId = d?.agentId ?? command?.jobId;
  const run = d?.run ?? command?.run;
  if (typeof agentId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(agentId)) return;
  if (run !== 'running' && run !== 'completed' && run !== 'failed' && run !== 'killed') return;
  if (item.status !== backgroundCallStatus(run) && !(run === 'killed' && item.status === 'skipped')) return;
  return { itemId, turnId, agentId, run, kind };
}

// Host process only. A wire event cannot carry this association. The proxy
// registers the rebuilt event and the lane consumes it once, at log append.
export interface AgyContinuation {
  /** Object identity belongs to one live host dispatch, never reconstructed from history. */
  dispatch: { turnId: string; inputId: string };
  nextTurnId: string;
  nextSrc: string;
  sessionKey: string;
  gen: number;
  turnId: string;
  itemId: string;
  jobId: string;
  launch: string;
  end: string;
  receipt: string;
  nativeId: string;
  matchesTarget(placementKind: string | undefined, target: { kind: string; flavor?: string } | undefined): boolean;
  current(): boolean;
}
export const agyContinuations = new WeakMap<HarnessEvent, AgyContinuation>();
