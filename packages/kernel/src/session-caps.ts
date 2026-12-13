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
  /**
   * Feature `session.config` (PL-4): the daemon can reopen the session's harness on the same native
   * session for a new model (a local instance, not a module's agent: the per-settings adapter), so a
   * harness that cannot switch in-process but resumes says `reopen`.
   */
  reopen?: boolean;
  /** A harness's own terminal UI holds the session now (`tui.attach` takeover): its model is changed there. */
  takeover?: boolean;
}

const INPUT: Record<string, SessionCaps['input']> = { none: 'none', pane: 'limited', native: 'full' };

/**
 * Whether a terminal agents-io did not open holds the session now (`Placement.observed`,
 * `SessionInfo.observed`): the binding that holds it declares a terminal, and not a tab agents-io
 * started (`origin: "pane"`). Read from that binding's declaration only, so a session the host
 * started and one a person opened go the same way while the same kind of terminal holds them
 * (decision 68).
 */
export function heldByTerminal(o: ObserveDeclaration | undefined): boolean {
  return o !== undefined && !launchedHere(o);
}

/**
 * Whether a binding's declaration is the host's own launch: the marker an executor puts on a terminal
 * it started in a tab itself (`origin: "pane"`, no part of `ObserveDeclaration`'s shape; older logs and
 * executors carry it too). It says which binding the host launched, never what kind of session it is
 * (decision 68): `Placement.hosting` and `running` never read it.
 */
export function launchedHere(o: ObserveDeclaration | undefined): boolean {
  return (o as { origin?: unknown } | undefined)?.origin === 'pane';
}

/**
 * Whether a turn's planned model is what its harness runs (the session index's `model_planned`):
 * where no terminal holds the session, where agents-io started the terminal (it starts it with the
 * plan), or where the terminal takes a model change typed into it (`paneCaps.modelSwitch: "turn"`).
 * A terminal a person started that takes none runs what they chose there.
 */
export function planSetsModel(o: ObserveDeclaration | undefined): boolean {
  return !heldByTerminal(o) || o?.paneCaps?.modelSwitch === 'turn';
}

export function deriveSessionCaps(s: SessionCapsSources): SessionCaps {
  const o = s.observe;
  // What a terminal the session is typed into takes from here (model, effort, plan, compact), whoever started it (decision 68).
  const pc = o?.paneCaps;
  // An observed session's input as it declares it (an unknown value: left out); any other session takes input.
  const input = o ? INPUT[o.input] : 'full';
  const readOnly = input === undefined ? undefined : input === 'none';
  // No run change applies: read only, taken over, or a terminal that declares no `paneCaps` (an older executor's).
  const frozen = (o !== undefined && pc === undefined) || readOnly === true || s.takeover === true;
  const p = s.probed;
  const compact =
    pc?.compact !== undefined
      ? readOnly !== true
      : s.compact !== undefined
        ? s.compact && readOnly !== true
        : undefined;
  const plan =
    pc?.plan !== undefined
      ? pc.plan && readOnly !== true
      : s.plan !== undefined
        ? s.plan && readOnly !== true
        : undefined;
  const caps: SessionCaps = {
    ...(input !== undefined ? { input } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    // The lane steers only on a harness that says it can (it queues instead); nothing on a read-only one.
    steer: readOnly === true || o?.input === 'pane' ? 'none' : p.steer,
    // A terminal typed into: whether it takes a message while the agent works (IN-11), as its executor declares it.
    ...(o?.input === 'pane' ? { typeAhead: o.typeAhead === true } : {}),
    interrupt: p.interrupt && (!o || o.interrupt !== 'none'),
    // The daemon's own queue: whatever was queued can be cancelled, unless nothing can be queued.
    ...(readOnly !== undefined ? { cancelQueued: !readOnly } : {}),
    approvals: p.approvals && (!o || o.answers !== 'none'),
    questions: p.questions && (!o || o.answers !== 'none'),
    resume: p.resume,
    ...(compact !== undefined ? { compact } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(s.tui !== undefined ? { tui: s.tui } : {}),
    ...(s.available !== undefined ? { available: s.available } : {}),
    ...runConfigCaps(s, frozen),
    ...attachmentCaps(o, readOnly === true),
  };
  return caps;
}

const MEDIA_KINDS = new Set(['image', 'file', 'audio']);
type MediaKind = 'image' | 'file' | 'audio';

/**
 * What media an input may carry, as an observed or pane-hosted session's executor declares it
 * (`ObserveDeclaration.attachments`): left out where nothing declares it; none on a read-only session.
 */
function attachmentCaps(o: ObserveDeclaration | undefined, readOnly: boolean): Pick<SessionCaps, 'attachments'> {
  if (!o || !Array.isArray(o.attachments)) return {};
  if (readOnly) return { attachments: { supported: false, reason: 'read_only' } };
  const kinds = [...new Set(o.attachments.filter((k): k is MediaKind => MEDIA_KINDS.has(k)))];
  return { attachments: kinds.length ? { supported: true, kinds } : { supported: false } };
}

/**
 * How a model or effort change applies (feature `session.config`, PL-4): `turn` where the harness
 * switches in-process, `reopen` where it resumes and the daemon can reopen it, else `none`; an
 * read-only or taken-over session `none`. A session typed into a terminal (its declaration) goes by
 * its `paneCaps`, whoever started that terminal (`'none'` / `'none'` when an older executor omits
 * them). Effort: as the
 * harness says (`turn`, or `none` when it says it has none); a harness that does not say goes with
 * its model where that reopens (`reopen`: the reopen takes the effort too), else it is left out.
 * `efforts` as declared.
 */
function runConfigCaps(s: SessionCapsSources, frozen: boolean): Pick<SessionCaps, 'modelSwitch' | 'effortSwitch' | 'efforts'> {
  const o = s.observe;
  if (o !== undefined) {
    if (frozen || o.paneCaps === undefined) {
      return { modelSwitch: 'none', effortSwitch: 'none' };
    }
    const pc = o.paneCaps;
    return {
      modelSwitch: pc.modelSwitch ?? 'none',
      effortSwitch: pc.effortSwitch ?? 'none',
      ...(pc.efforts !== undefined ? { efforts: [...pc.efforts] } : {}),
    };
  }
  const p = s.probed;
  const modelSwitch = frozen ? 'none' : p.switchModelMidSession ? 'turn' : s.reopen === true && p.resume ? 'reopen' : 'none';
  const effortSwitch = frozen ? 'none' : p.switchEffortMidSession === true ? 'turn' : p.switchEffortMidSession === false ? 'none' : modelSwitch === 'reopen' ? 'reopen' : undefined;
  return { modelSwitch, ...(effortSwitch !== undefined ? { effortSwitch } : {}), ...(p.efforts !== undefined && !frozen ? { efforts: [...p.efforts] } : {}) };
}

/**
 * The `aio sessions` column: `read only`, or `can ` and what of steer, stop and queue the session
 * can do (`can steer,stop,queue`; `can nothing` when none).
 */
export function capsColumn(c: SessionCaps): string {
  if (c.readOnly) return 'read only';
  const can = [
    c.typeAhead === true ? 'type ahead' : c.steer !== undefined && c.steer !== 'none' ? 'steer' : undefined,
    c.interrupt ? 'stop' : undefined,
    c.input === 'full' ? 'queue' : c.input === 'limited' ? 'typed input' : undefined,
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
  if (c.input === 'limited') can.push(c.typeAhead === true ? 'input typed into its terminal, also while it works' : 'input typed into its terminal');
  if (c.steer === 'native') can.push('steer mid-turn');
  else if (c.steer === 'tool_boundary') can.push('steer at tool boundaries');
  else if (c.typeAhead === true) {
    // Typed in while it works (IN-11): a message sent mid-turn goes in at once, nothing to say it cannot.
  } else if (c.steer === 'none') cannot.push(c.typeAhead === false ? 'input while it works (queued until it is free)' : 'steer (queued instead)');
  if (c.interrupt === true) can.push('stop');
  else if (c.interrupt === false) cannot.push('stop');
  if (c.approvals === true) can.push('approvals');
  if (c.questions === true) can.push('questions');
  if (c.compact === true) can.push('compact');
  if (c.plan === true) can.push('plan mode');
  if (c.attachments?.supported === true) can.push(`attachments (${(c.attachments.kinds ?? []).join(', ')})`);
  if (c.tui === 'join' || c.tui === 'takeover') can.push('terminal UI');
  const line = `can: ${can.length ? can.join(', ') : 'queue only'}${cannot.length ? `; cannot: ${cannot.join(', ')}` : ''}`;
  return c.available === 'away' ? `${line}; its machine is away (inputs wait)` : line;
}
