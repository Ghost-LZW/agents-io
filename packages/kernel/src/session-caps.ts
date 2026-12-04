import type { HarnessCaps, ObserveDeclaration, SessionCaps } from '@agents-io/protocol';

/**
 * What a session can do (feature `session.caps`, INVARIANTS CL-1; docs/HOSTS.md §4.18), from what is
 * declared, never guessed: `probed` is what the session's lane goes by (the caps it probed, or its
 * instance's probe where that does not depend on the session); `observe` the latest declaration of
 * an observed session. A field the daemon cannot tell is left out.
 */
export interface SessionCapsSources {
  probed: HarnessCaps;
  observe?: ObserveDeclaration;
  /** `/compact` and `/plan` as the daemon honours them for the session (`sessionRun`). */
  compact?: boolean;
  plan?: boolean;
  tui?: SessionCaps['tui'];
  available?: SessionCaps['available'];
}

const INPUT: Record<string, SessionCaps['input']> = { none: 'none', pane: 'limited', native: 'full' };

export function deriveSessionCaps(s: SessionCapsSources): SessionCaps {
  const o = s.observe;
  // An observed session's input as it declares it (an unknown value: left out); any other session takes input.
  const input = o ? INPUT[o.input] : 'full';
  const readOnly = input === undefined ? undefined : input === 'none';
  const p = s.probed;
  const caps: SessionCaps = {
    ...(input !== undefined ? { input } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    observed: o !== undefined,
    // The lane steers only on a harness that says it can (it queues instead); nothing on a read-only one.
    steer: readOnly === true ? 'none' : p.steer,
    interrupt: p.interrupt && (!o || o.interrupt !== 'none'),
    // The daemon's own queue: whatever was queued can be cancelled, unless nothing can be queued.
    ...(readOnly !== undefined ? { cancelQueued: !readOnly } : {}),
    approvals: p.approvals && (!o || o.answers !== 'none'),
    questions: p.questions && (!o || o.answers !== 'none'),
    resume: p.resume,
    ...(s.compact !== undefined ? { compact: s.compact && readOnly !== true } : {}),
    ...(s.plan !== undefined ? { plan: s.plan && readOnly !== true } : {}),
    ...(s.tui !== undefined ? { tui: s.tui } : {}),
    ...(s.available !== undefined ? { available: s.available } : {}),
  };
  return caps;
}

/**
 * The `aio sessions` column: `read only`, or `can ` and what of steer, stop and queue the session
 * can do (`can steer,stop,queue`; `can nothing` when none).
 */
export function capsColumn(c: SessionCaps): string {
  if (c.readOnly) return 'read only';
  const can = [
    c.steer !== undefined && c.steer !== 'none' ? 'steer' : undefined,
    c.interrupt ? 'stop' : undefined,
    c.input === 'full' ? 'queue' : c.input === 'limited' ? 'owner input' : undefined,
  ].filter((x): x is string => x !== undefined);
  return `can ${can.length ? can.join(',') : 'nothing'}${c.available === 'away' ? ' (away)' : ''}`;
}

/**
 * One line for people (`aio attach`'s header, the chat `/status`): `read only: <note>`, or
 * `can: …` with what the session cannot do after it (`; cannot: steer, stop`), and `away` while its
 * machine is not connected.
 */
export function capsLine(c: SessionCaps, note?: string): string {
  if (c.readOnly) return note ? (note.startsWith('read only') ? note : `read only: ${note}`) : 'read only: this session takes no input from here';
  const can: string[] = [];
  const cannot: string[] = [];
  if (c.input === 'limited') can.push('input typed into its terminal (owner only)');
  if (c.steer === 'native') can.push('steer mid-turn');
  else if (c.steer === 'tool_boundary') can.push('steer at tool boundaries');
  else if (c.steer === 'none') cannot.push('steer (queued instead)');
  if (c.interrupt === true) can.push('stop');
  else if (c.interrupt === false) cannot.push('stop');
  if (c.approvals === true) can.push('approvals');
  if (c.questions === true) can.push('questions');
  if (c.compact === true) can.push('compact');
  if (c.plan === true) can.push('plan mode');
  if (c.tui === 'join' || c.tui === 'takeover') can.push('terminal UI');
  const line = `can: ${can.length ? can.join(', ') : 'queue only'}${cannot.length ? `; cannot: ${cannot.join(', ')}` : ''}`;
  return c.available === 'away' ? `${line}; its machine is away (inputs wait)` : line;
}
