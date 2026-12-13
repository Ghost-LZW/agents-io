/*
 * The plain text of the host's `status` (feature `host.status`, INVARIANTS SR-1): what `aio status` prints on the host and
 * from an agent's reach CLI. No schema here (`@agents-io/protocol/lite`).
 */
import type { HostStatusAnswer } from './client.js';

/** `aio status`'s text (the host's CLI and an agent's reach CLI): what the host archives by itself (SR-1), one line each. */
export function hostStatusLines(s: HostStatusAnswer, now = Date.now()): string[] {
  const r = s.sessionRetention;
  const span = (ms: number) => (ms % 86_400_000 === 0 ? `${ms / 86_400_000}d` : ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : ms % 60_000 === 0 ? `${ms / 60_000}m` : `${Math.round(ms / 1000)}s`);
  const lines = [
    `session retention: ${r.enabled ? 'on' : 'off'}`,
    ...(r.manualOwnerSessions ? ['  direct owner conversations: manual close only (no self-retirement, parking, automatic role retirement or sweep)'] : []),
    `  dead at start: ${r.deadAfterMs !== undefined ? `archived ${span(r.deadAfterMs)} after its last event (its upstream is told)` : 'off'}`,
    `  ended: ${r.endedAfterMs !== undefined ? `archived ${span(r.endedAfterMs)} after its last event (a quiet record)` : 'off'}`,
    `  never: a role, a running harness, an open request, queued input, a waiter, the owner's or a configured session, a channel's${r.keep.length ? `, ${r.keep.join(', ')}` : ''}`,
  ];
  if (r.enabled) lines.push(`  last sweep: ${r.lastSweepAt !== undefined ? `${span(Math.max(0, Math.round((now - r.lastSweepAt) / 1000)) * 1000)} ago` : 'none yet'} (every ${span(r.sweepEveryMs)}); archived since start: ${r.archived.deadAtStart} dead at start, ${r.archived.ended} ended`);
  return lines;
}
