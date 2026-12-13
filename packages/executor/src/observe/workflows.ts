import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { WorkflowSummary } from '@agents-io/protocol';

// Claude writes each attempt under its own agentId. The call key, when present,
// identifies retries. Keep the start position, irrespective of completion order.
// See Persona server/internal/node/workflows.go (MIT).
export interface WorkflowAgent {
  agentId: string;
  label?: string;
  phase?: string;
  attempt?: number;
  failed?: boolean;
  result?: string;
}

const record = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const text = (v: unknown, size: number) => typeof v === 'string' ? v.trim().slice(0, size) : '';
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const keyOf = (file: string) => {
  const st = statSync(file);
  return [st.dev, st.ino, st.mtimeMs, st.ctimeMs, st.size].join(':');
};
type Journal = { key: string; rows: WorkflowAgent[]; replaced: Set<string> };
const cache = new Map<string, Journal>();

export function workflowEntries(dir: string): Pick<Journal, 'rows' | 'replaced'> {
  const path = join(dir, 'journal.jsonl');
  let key: string;
  let contents: string;
  try {
    key = keyOf(path);
    const prior = cache.get(path);
    if (prior?.key === key) return prior;
    contents = readFileSync(path, 'utf8');
  } catch { return { rows: [], replaced: new Set() }; }
  const calls = new Map<string, WorkflowAgent>();
  const byId = new Map<string, WorkflowAgent>();
  const replaced = new Set<string>();
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try { row = record(JSON.parse(line)); } catch { continue; }
    const id = row.agentId;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) continue;
    const entry = byId.get(id) ?? { agentId: id };
    const phase = text(row.phase, 256);
    const label = text(row.label, 1000);
    if (phase) entry.phase = phase;
    if (label) entry.label = label;
    if (row.type === 'started' && typeof row.key === 'string' && row.key) {
      const previous = calls.get(row.key);
      if (previous && previous !== entry) {
        replaced.add(previous.agentId);
        entry.attempt = (previous.attempt ?? 1) + 1;
      }
      calls.set(row.key, entry);
    }
    if (row.type === 'result' || row.type === 'failed') {
      entry.failed = row.type === 'failed';
      const result = row.result ?? row.error ?? row.message ?? '';
      entry.result = typeof result === 'string' ? result : JSON.stringify(result);
    }
    byId.set(id, entry);
  }
  const journal = { key, rows: [...byId.values()].filter(row => !replaced.has(row.agentId)), replaced };
  // The live watcher and the on-demand reader share the journal. A very large
  // run is used by its caller only, so completed conversations don't retain it.
  if (contents.length <= 1_000_000) {
    if (cache.size >= 16) cache.delete(cache.keys().next().value!);
    cache.set(path, journal);
  }
  return journal;
}

export function workflowState(dir: string): WorkflowSummary {
  const file = join(dir, '..', '..', '..', 'workflows', basename(dir) + '.json');
  const fallback: WorkflowSummary = { status: 'running', phases: [] };
  let state: Record<string, unknown>;
  try { state = record(JSON.parse(readFileSync(file, 'utf8'))); } catch { return fallback; }
  const raw = text(state.status, 64).toLowerCase();
  const status = ['failed', 'error'].includes(raw) ? 'failed'
    : ['killed', 'aborted', 'cancelled', 'canceled', 'stopped'].includes(raw) ? 'killed'
    : ['completed', 'complete', 'finished', 'done', 'succeeded', 'success'].includes(raw) ? 'completed' : 'running';
  const phases = Array.isArray(state.phases)
    ? [...new Set(state.phases.map(p => text(typeof p === 'string' ? p : record(p).title, 256)).filter(Boolean))].slice(0, 256) : [];
  const name = text(state.workflowName, 512);
  const summary = text(state.summary, 4000);
  const error = text(state.error, 4000);
  return {
    status, phases,
    ...(name ? { name } : {}), ...(summary ? { summary } : {}), ...(error ? { error } : {}),
    ...(count(state.startTime) ? { startedAt: state.startTime as number } : {}),
    ...(count(state.durationMs) ? { durationMs: state.durationMs as number } : {}),
  };
}
