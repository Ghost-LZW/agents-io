import { describe, expect, it } from 'vitest';
import { SessionCaps, errors, type HarnessCaps, type ObserveDeclaration } from '@agents-io/protocol';
import { capsColumn, capsLine, deriveSessionCaps } from '../src/session-caps.js';

/*
 * How `SessionInfo.caps` is derived (feature `session.caps`, INVARIANTS CL-1): from the probed caps
 * and an observed session's declaration only, never guessed; what is unknown is left out.
 */

const probed: HarnessCaps = {
  steer: 'tool_boundary',
  interrupt: true,
  approvals: true,
  questions: true,
  tokenDeltas: false,
  cancelQueued: true,
  injectWithoutTurn: false,
  resume: true,
  switchModelMidSession: true,
  switchProfileMidSession: false,
};
/** What an observe instance probes (nothing can be done to the terminal agent from here). */
const observeProbe: HarnessCaps = { ...probed, steer: 'none', interrupt: false, approvals: false, questions: false, resume: false };
const decl = (o: Partial<ObserveDeclaration>): ObserveDeclaration => ({ input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', ...o });

describe('session caps derivation', () => {
  it('a session that is not observed: input full, the probed steer, interrupt, approvals, questions and resume, the queue cancellable; what the daemon honours for compact, plan and the terminal UI #CL-1', () => {
    const c = deriveSessionCaps({ probed, compact: true, plan: false, tui: 'takeover', available: 'ready' });
    expect(c).toEqual({ input: 'full', readOnly: false, steer: 'tool_boundary', interrupt: true, cancelQueued: true, approvals: true, questions: true, resume: true, compact: true, plan: false, tui: 'takeover', available: 'ready', modelSwitch: 'turn' });
    expect(errors(SessionCaps, c)).toEqual([]);
    expect(capsColumn(c)).toBe('can steer,stop,queue');
    expect(capsLine(c)).toBe('can: steer at tool boundaries, stop, approvals, questions, compact, terminal UI');
  });

  it('what the daemon cannot tell is left out: no compact, plan, tui or available given, none said #CL-1', () => {
    const c = deriveSessionCaps({ probed: { ...probed, steer: 'none', interrupt: false } });
    // `modelSwitch` follows from `switchModelMidSession`, always probed; `effortSwitch` only when the harness says (feature session.config).
    expect(Object.keys(c).sort()).toEqual(['approvals', 'cancelQueued', 'input', 'interrupt', 'modelSwitch', 'questions', 'readOnly', 'resume', 'steer']);
    expect(capsColumn(c)).toBe('can queue');
    expect(capsLine(c)).toBe('can: approvals, questions; cannot: steer (queued instead), stop');
  });

  it('an observed session takes input as its declaration says: none is read only (nothing to steer, stop, compact or cancel), pane is limited, native is full; its declaration narrows interrupt and answers; an input value not known is left out #CL-1', () => {
    const none = deriveSessionCaps({ probed: observeProbe, observe: decl({ note: 'read only: a terminal; type in its terminal' }), compact: true, plan: true });
    expect(none).toMatchObject({ input: 'none', readOnly: true, steer: 'none', interrupt: false, cancelQueued: false, approvals: false, questions: false, compact: false, plan: false });
    expect(capsColumn(none)).toBe('read only');
    expect(capsLine(none, 'read only: a terminal; type in its terminal')).toBe('read only: a terminal; type in its terminal');
    expect(capsLine(none)).toBe('read only: this session takes no input from here');

    // As an observe instance probes it: nothing to steer (the probe says so; the derivation passes it on).
    const pane = deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'pane', answers: 'none', interrupt: 'none' }) });
    expect(pane).toMatchObject({ input: 'limited', readOnly: false, steer: 'none', interrupt: false, approvals: false, questions: false, cancelQueued: true });
    expect(capsColumn(pane)).toBe('can typed input');
    // Decision 68: typed input is admitted as for any session, whoever started the terminal; nothing says owner only.
    expect(capsLine(pane)).toBe('can: input typed into its terminal; cannot: input while it works (queued until it is free), stop');
    const hosted = deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'pane', origin: 'pane', answers: 'none', interrupt: 'none' }) });
    expect(capsLine(hosted)).not.toContain('owner only');
    expect(capsColumn(hosted)).toBe(capsColumn(pane));

    // A terminal typed into says whether it takes a message while the agent works (IN-11): Claude Code yes, Codex and agy no.
    expect(pane).toMatchObject({ typeAhead: false });
    const claude = deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'pane', answers: 'screen', interrupt: 'keys', typeAhead: true }) });
    expect(claude).toMatchObject({ input: 'limited', steer: 'none', typeAhead: true });
    expect(errors(SessionCaps, claude)).toEqual([]);
    expect(capsLine(claude)).toBe('can: input typed into its terminal, also while it works; cannot: stop');
    const codex = deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'pane', answers: 'screen', interrupt: 'keys' }) });
    expect(codex).toMatchObject({ input: 'limited', steer: 'none', typeAhead: false });
    expect(capsLine(codex)).toBe('can: input typed into its terminal; cannot: input while it works (queued until it is free), stop');
    // Read only, or not a terminal: nothing said.
    expect(none).not.toHaveProperty('typeAhead');
    expect(deriveSessionCaps({ probed })).not.toHaveProperty('typeAhead');

    const native = deriveSessionCaps({ probed, observe: decl({ input: 'native', answers: 'native', interrupt: 'native' }) });
    expect(native).toMatchObject({ input: 'full', readOnly: false, interrupt: true, approvals: true, questions: true });

    const future = deriveSessionCaps({ probed, observe: decl({ input: 'voice' }) });
    expect(future).not.toHaveProperty('input');
    expect(future).not.toHaveProperty('readOnly');
    expect(future).not.toHaveProperty('cancelQueued');
    expect(errors(SessionCaps, future)).toEqual([]);
  });

  it('how a model or effort change applies: turn where the harness switches in-process, reopen where it resumes and the daemon can reopen it, else none; observed, read-only and taken-over sessions none; effort as the harness says, levels only when declared #PL-4 #CL-1', () => {
    // Claude Code / Codex: in-process, per turn; Claude Code's levels.
    const cc = deriveSessionCaps({ probed: { ...probed, switchEffortMidSession: true, efforts: ['low', 'high'] }, reopen: true });
    expect(cc).toMatchObject({ modelSwitch: 'turn', effortSwitch: 'turn', efforts: ['low', 'high'] });
    expect(errors(SessionCaps, cc)).toEqual([]);
    // ACP: the model per turn (its model config option); no effort.
    expect(deriveSessionCaps({ probed: { ...probed, switchModelMidSession: true, switchEffortMidSession: false }, reopen: true })).toMatchObject({ modelSwitch: 'turn', effortSwitch: 'none' });
    // No in-process switch, resumes: reopen where the daemon can reopen it (a local instance whose resumed open applies the run), none elsewhere.
    const fixed = { ...probed, switchModelMidSession: false, switchEffortMidSession: false };
    expect(deriveSessionCaps({ probed: fixed, reopen: true })).toMatchObject({ modelSwitch: 'reopen', effortSwitch: 'none' });
    expect(deriveSessionCaps({ probed: fixed, reopen: false })).toMatchObject({ modelSwitch: 'none' });
    expect(deriveSessionCaps({ probed: { ...fixed, resume: false }, reopen: true })).toMatchObject({ modelSwitch: 'none' });
    // A harness that does not say about effort: with its model where that reopens (the reopen takes the effort too), else left out (an older executor's inventory), never guessed.
    const { switchEffortMidSession: _s, ...unsaid } = fixed;
    expect(deriveSessionCaps({ probed: unsaid, reopen: true })).toMatchObject({ modelSwitch: 'reopen', effortSwitch: 'reopen' });
    expect(deriveSessionCaps({ probed: unsaid, reopen: false })).not.toHaveProperty('effortSwitch');
    expect(deriveSessionCaps({ probed })).not.toHaveProperty('effortSwitch');
    expect(deriveSessionCaps({ probed })).not.toHaveProperty('efforts');
    // An observed terminal agent, and a session its terminal UI holds: changed there.
    const observed = deriveSessionCaps({ probed: { ...observeProbe, switchEffortMidSession: true, efforts: ['low'] }, observe: decl({}), reopen: true });
    expect(observed).toMatchObject({ modelSwitch: 'none', effortSwitch: 'none' });
    expect(observed).not.toHaveProperty('efforts');
    expect(deriveSessionCaps({ probed: { ...probed, switchEffortMidSession: true }, takeover: true })).toMatchObject({ modelSwitch: 'none', effortSwitch: 'none' });
  });

  it('attachments as the executor declares them: its staged kinds where it types input, none where it stages nothing, none on a read-only session, left out where nothing declares them #CL-1', () => {
    const typed = deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'pane', attachments: ['image', 'file', 'audio', 'video'] }) });
    expect(typed.attachments).toEqual({ supported: true, kinds: ['image', 'file', 'audio'] });
    expect(errors(SessionCaps, typed)).toEqual([]);
    expect(capsLine(typed)).toContain('attachments (image, file, audio)');
    expect(deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'pane', attachments: [] }) }).attachments).toEqual({ supported: false });
    const readOnly = deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'none', attachments: ['image'] }) });
    expect(readOnly.attachments).toEqual({ supported: false, reason: 'read_only' });
    expect(errors(SessionCaps, readOnly)).toEqual([]);
    // An older executor that does not say, and a session no executor speaks for: not declared.
    expect(deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'pane' }) })).not.toHaveProperty('attachments');
    expect(deriveSessionCaps({ probed })).not.toHaveProperty('attachments');
  });

  it('a session whose machine is away says so: its inputs wait #CL-1', () => {
    const c = deriveSessionCaps({ probed: { ...probed, steer: 'none' }, available: 'away' });
    expect(capsColumn(c)).toBe('can stop,queue (away)');
    expect(capsLine(c)).toBe('can: stop, approvals, questions; cannot: steer (queued instead); its machine is away (inputs wait)');
  });

  it('a host-launched pane session (origin: pane) uses paneCaps when interactive, falls back to none/none without paneCaps, and stays frozen while readOnly or taken over #CL-1 #PL-9', () => {
    const withCaps = deriveSessionCaps({
      probed: observeProbe,
      observe: decl({
        input: 'pane',
        answers: 'screen',
        interrupt: 'keys',
        origin: 'pane',
        paneCaps: { modelSwitch: 'turn', effortSwitch: 'turn', efforts: ['low', 'medium', 'high'], compact: '/compact', plan: true },
      }),
      compact: false,
      plan: false,
    });
    expect(withCaps).toMatchObject({
      input: 'limited',
      readOnly: false,
      compact: true,
      plan: true,
      modelSwitch: 'turn',
      effortSwitch: 'turn',
      efforts: ['low', 'medium', 'high'],
    });
    expect(errors(SessionCaps, withCaps)).toEqual([]);

    const codexPane = deriveSessionCaps({
      probed: observeProbe,
      observe: decl({
        input: 'pane',
        origin: 'pane',
        paneCaps: { modelSwitch: 'none', effortSwitch: 'none', compact: '/compact', plan: false },
      }),
      compact: false,
      plan: true,
    });
    expect(codexPane).toMatchObject({
      compact: true,
      plan: false,
      modelSwitch: 'none',
      effortSwitch: 'none',
    });

    // Older executor omitting paneCaps: falls back conservatively to none/none.
    const olderExec = deriveSessionCaps({
      probed: { ...observeProbe, switchModelMidSession: true, switchEffortMidSession: true, efforts: ['low'] },
      observe: decl({ input: 'pane', origin: 'pane' }),
      compact: false,
      plan: false,
    });
    expect(olderExec).toMatchObject({ modelSwitch: 'none', effortSwitch: 'none', compact: false, plan: false });
    expect(olderExec).not.toHaveProperty('efforts');

    // Startup screen (input: 'none') stays readOnly & frozen even with paneCaps.
    const startup = deriveSessionCaps({
      probed: observeProbe,
      observe: decl({
        input: 'none',
        origin: 'pane',
        starting: true,
        paneCaps: { modelSwitch: 'turn', effortSwitch: 'turn', efforts: ['low'], compact: '/compact', plan: true },
      }),
    });
    expect(startup).toMatchObject({
      readOnly: true,
      compact: false,
      plan: false,
      modelSwitch: 'none',
      effortSwitch: 'none',
    });
    expect(startup).not.toHaveProperty('efforts');
  });

  it('a terminal a person opened (no origin) or resumed by hand goes by its paneCaps as one the host started does; read only stays frozen; no paneCaps (an older executor) none #CL-1 #PL-4', () => {
    const paneCaps = { modelSwitch: 'turn' as const, effortSwitch: 'turn' as const, efforts: ['low', 'medium', 'high'], compact: '/compact', plan: true };
    const observed = deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'pane', answers: 'screen', interrupt: 'keys', paneCaps }) });
    expect(observed).toMatchObject({ input: 'limited', readOnly: false, modelSwitch: 'turn', effortSwitch: 'turn', efforts: ['low', 'medium', 'high'], compact: true, plan: true });
    expect(errors(SessionCaps, observed)).toEqual([]);
    // The same declaration with origin: pane gives the same caps (one kind of session, decision 68).
    const hosted = deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'pane', answers: 'screen', interrupt: 'keys', origin: 'pane', paneCaps }) });
    expect({ ...hosted }).toEqual({ ...observed });
    // Read only: nothing applies, whatever it declares.
    const readOnly = deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'none', paneCaps }) });
    expect(readOnly).toMatchObject({ readOnly: true, modelSwitch: 'none', effortSwitch: 'none', compact: false, plan: false });
    expect(readOnly).not.toHaveProperty('efforts');
    // Taken over: none.
    expect(deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'pane', paneCaps }), takeover: true })).toMatchObject({ modelSwitch: 'none', effortSwitch: 'none' });
    // An older executor's observed terminal says no paneCaps: frozen.
    expect(deriveSessionCaps({ probed: observeProbe, observe: decl({ input: 'pane' }) })).toMatchObject({ modelSwitch: 'none', effortSwitch: 'none' });
  });
});
