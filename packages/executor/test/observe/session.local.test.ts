import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessEvent, HarnessSession } from '@agents-io/protocol';
import { fileKeyOf } from '../../src/observe/discover.js';
import { Observer } from '../../src/observe/observer.js';
import { INPUT_OPTION, OBSERVE_CURSOR_OPTION, OBSERVE_REOPEN_OPTION, ObserveHarness, type ObserveSession, type ObsCursor } from '../../src/observe/session.js';
import { PaneHerdr } from '../../src/pane/herdr.js';
import { claudeDir, fixture, psText, tmp } from './helpers.js';

/*
 * An adopted terminal agent (docs/design/observe-only §4.6, increment 1b): the observe instance's
 * session emits the parsed events with their transcript cursor; reopened from a cursor it sends
 * nothing twice; the agent's exit drains the transcript, ends an open turn `process_exited`, and ends
 * the stream; typed input is refused, read only.
 */

const T = 1_796_000_000;
const SESSION = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
const CWD = '/home/dev/src/app';
const PID = 4242;
const run = { harness: 'observe-claude', model: '', profile: 'default' };

const lines = readFileSync(fixture('typed-turn.jsonl'), 'utf8').split('\n').filter(Boolean);
/** Up to the plan's tool call (mid-turn), and the rest. */
const cut = lines.findIndex((l) => l.includes('toolu_todo1')) + 1;

let stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.reverse()) await s().catch(() => undefined);
  stops = [];
});

function machine() {
  const base = tmp();
  const c = claudeDir(base);
  c.registry(PID, { sessionId: SESSION, cwd: CWD, procStartSec: T, status: 'busy' });
  const path = c.transcript(CWD, SESSION, []);
  appendFileSync(path, lines.slice(0, cut).join('\n') + '\n');
  const state = { alive: true, psFails: false };
  const ps = () => {
    if (state.psFails) throw new Error('ps timed out');
    return state.alive
      ? psText([
          { pid: 100, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
          { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
          { pid: PID, ppid: 200, startSec: T, command: 'claude' },
        ])
      : psText([{ pid: 100, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' }]);
  };
  /** A restarted executor: a new observer and instance on the same machine. */
  const restart = () => {
    const observer = new Observer({ claudeConfigDirs: [c.dir], ps, herdr: 'off', scanMs: 30 });
    const harness = new ObserveHarness({ name: 'observe-claude', observer, pace: { runningMs: 10, idleMs: 20, scanMs: 30 }, alive: () => state.alive });
    stops.push(() => harness.dispose());
    return { observer, harness };
  };
  const { observer, harness } = restart();
  return { path, state, observer, harness, c, restart };
}

/** Collect a session's events until `until` holds (or the stream ends). */
async function collect(s: HarnessSession, until: (evs: HarnessEvent[]) => boolean, ms = 5000): Promise<HarnessEvent[]> {
  const out: HarnessEvent[] = [];
  const it = s.events[Symbol.asyncIterator]();
  const deadline = Date.now() + ms;
  while (!until(out)) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`timed out; got ${out.map((e) => e.body.t).join(', ')}`);
    const r = await Promise.race([it.next(), new Promise<'t'>((done) => setTimeout(() => done('t'), left))]);
    if (r === 't' || r.done) break;
    out.push(r.value);
  }
  return out;
}

const cursorOf = (e: HarnessEvent) => (e.native as { obs: ObsCursor }).obs;
const shape = (e: HarnessEvent) => JSON.stringify(e.body);
const completed = (evs: HarnessEvent[]) => evs.some((e) => e.body.t === 'turn.completed');

describe('an adopted terminal agent (observe-only §4.6)', () => {
  it('sends the last turn with a cursor on every event, then what the terminal writes; typed input is refused, read only #OV-3', async () => {
    const m = machine();
    const s = await m.harness.open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: SESSION });
    const first = await collect(s, (evs) => evs.some((e) => e.body.t === 'item.started' && e.body.item.itemId === 'toolu_todo1'));
    expect(first[0]!.body).toMatchObject({ t: 'session.bound', nativeId: SESSION, observe: { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'iTerm2' } });
    expect(first.find((e) => e.body.t === 'turn.started')!.body).toMatchObject({ turnId: 'o:p-0001', initiator: 'foreign' });
    for (const e of first) expect(cursorOf(e)).toMatchObject({ nativeId: SESSION, turnStart: expect.any(Number), n: expect.any(Number) });
    await expect(s.startTurn('t1', [], run)).rejects.toMatchObject({ code: 'input_unavailable' });

    appendFileSync(m.path, lines.slice(cut).join('\n') + '\n');
    const rest = await collect(s, completed);
    expect(rest.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toEqual([expect.objectContaining({ turnId: 'o:p-0001', status: 'completed' })]);
    expect(rest.find((e) => e.body.t === 'text.snapshot' && e.body.final)!.body).toMatchObject({ text: 'One test fails: parses dates.\n\nIt is off by one day.' });
    await s.close('test');
  });

  it('reopened from any event’s cursor, it sends exactly the events after it, never one twice #OV-6', async () => {
    const m = machine();
    appendFileSync(m.path, lines.slice(cut).join('\n') + '\n');
    const s = await m.harness.open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: SESSION });
    // Events read from lines (`n > 0`); the import's `session.bound` and plan are not lines.
    const all = (await collect(s, completed)).filter((e) => cursorOf(e).n > 0);
    await s.close('test');
    expect(all.length).toBeGreaterThan(6);
    for (let k = 1; k < all.length; k++) {
      const s2 = await m.harness.open({ sessionKey: 'b1', generation: 2, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(all[k - 1]!), [OBSERVE_REOPEN_OPTION]: true } });
      const again = await collect(s2, (evs) => evs.length >= all.length - k, 1500).catch(() => []);
      await s2.close('test');
      expect(again.map(shape), `after event ${k}`).toEqual(all.slice(k).map(shape));
    }
  });

  it('the agent exits: what it wrote is read first, an open turn ends ambiguous process_exited, and the stream ends', async () => {
    const m = machine();
    const s = await m.harness.open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: SESSION });
    await collect(s, (evs) => evs.some((e) => e.body.t === 'turn.started'));
    // Two more lines of the turn, then the process is gone before the turn ends.
    appendFileSync(m.path, lines.slice(cut, cut + 2).join('\n') + '\n');
    m.state.alive = false;
    const tail = await collect(s, () => false, 3000);
    expect(tail.some((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'toolu_todo1')).toBe(true);
    expect(tail.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toEqual([expect.objectContaining({ status: 'ambiguous', error: expect.objectContaining({ code: 'process_exited' }) })]);
  });

  it('no live terminal agent holds the id: observe_gone; without one but with a cursor, the rest of its transcript is drained', async () => {
    const m = machine();
    await expect(m.harness.open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: 'not-a-live-one' })).rejects.toMatchObject({ code: 'observe_gone' });
    const s = await m.harness.open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: SESSION });
    const seen = await collect(s, (evs) => evs.some((e) => e.body.t === 'turn.started'));
    await s.close('test');
    m.state.alive = false;
    await m.observer.scan();
    appendFileSync(m.path, lines.slice(cut).join('\n') + '\n');
    const s2 = await m.harness.open({ sessionKey: 'b1', generation: 2, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(seen.at(-1)!), [OBSERVE_REOPEN_OPTION]: true } });
    const rest = await collect(s2, () => false, 2000);
    expect(rest.some((e) => e.body.t === 'turn.started')).toBe(false);
    expect(rest.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toEqual([expect.objectContaining({ turnId: 'o:p-0001', status: 'completed' })]);
    // Without OBSERVE_REOPEN_OPTION, an already-ended/unbound cursor open immediately refuses observe_gone (P2-3).
    await expect(
      m.harness.open({ sessionKey: 'b1-host', generation: 1, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(seen.at(-1)!) } }),
    ).rejects.toMatchObject({ code: 'observe_gone' });
  });

  it('every cursor names the terminal agent’s process (its owner)', async () => {
    const m = machine();
    const s = await m.harness.open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: SESSION });
    const evs = await collect(s, (e) => e.some((x) => x.body.t === 'turn.started'));
    await s.close('test');
    for (const e of evs) expect(cursorOf(e).owner).toBe(`pid:${PID}:${T}`);
  });

  it('reopened after a restart whose first scan failed: it waits for the process, never takes it for exited #OV-6', async () => {
    const m = machine();
    const s = await m.harness.open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: SESSION });
    const seen = await collect(s, (evs) => evs.some((e) => e.body.t === 'turn.started'));
    await s.close('test');
    m.state.psFails = true;
    const r = m.restart();
    const s2 = await r.harness.open({ sessionKey: 'b1', generation: 2, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(seen.at(-1)!), [OBSERVE_REOPEN_OPTION]: true } });
    const meanwhile = await collect(s2, () => false, 300);
    expect(meanwhile.filter((e) => e.body.t === 'turn.completed')).toEqual([]);
    m.state.psFails = false;
    appendFileSync(m.path, lines.slice(cut).join('\n') + '\n');
    const rest = await collect(s2, completed);
    expect(rest.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toEqual([expect.objectContaining({ turnId: 'o:p-0001', status: 'completed' })]);
    await s2.close('test');
  });

  it('reopened after the process lost its binding or missed a `/clear`: ends the old session cleanly with conversation_cleared and an actionable notice, never following the new conversation in the old session #OV-6', async () => {
    // Case 1: reopened while registry names no session id (confirmed unbind).
    const m = machine();
    const s = await m.harness.open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: SESSION });
    const seen = await collect(s, (evs) => evs.some((e) => e.body.t === 'turn.started'));
    await s.close('test');
    const reg = m.c.registry(PID, { sessionId: SESSION, cwd: CWD, procStartSec: T, status: 'busy' });
    writeFileSync(reg, JSON.stringify({ ...JSON.parse(readFileSync(reg, 'utf8')), sessionId: undefined }));
    const r = m.restart();
    const s2 = await r.harness.open({ sessionKey: 'b1', generation: 2, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(seen.at(-1)!), [OBSERVE_REOPEN_OPTION]: true } });
    const evsUnbound = await collect(s2, () => false, 1000);
    await s2.ended;
    expect(evsUnbound.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toEqual([
      expect.objectContaining({ turnId: 'o:p-0001', error: expect.objectContaining({ code: 'conversation_cleared' }) }),
    ]);
    expect(evsUnbound.find((e) => e.body.t === 'notice')?.body).toMatchObject({
      code: 'other',
      message: expect.stringContaining('left conversation without proving a new one'),
    });
    expect(s2.nativeId()).toBe(SESSION);

    // Case 2: reopened after a `/clear` it missed: ends old session naming NEXT, never mutating nativeId().
    const m2 = machine();
    const sa = await m2.harness.open({ sessionKey: 'b2', generation: 1, cwd: '/', run, resume: SESSION });
    const seen2 = await collect(sa, (evs) => evs.some((e) => e.body.t === 'turn.started'));
    await sa.close('test');
    const NEXT = '7c2f1d3b-2222-4d3e-8f40-1b2c3d4e5f60';
    m2.c.transcript(CWD, NEXT, [JSON.parse(lines[0]!)]);
    m2.c.registry(PID, { sessionId: NEXT, cwd: CWD, procStartSec: T, status: 'idle' });
    const r2 = m2.restart();
    const sb = await r2.harness.open({ sessionKey: 'b2', generation: 2, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(seen2.at(-1)!), [OBSERVE_REOPEN_OPTION]: true } });
    const evsSwitched = await collect(sb, () => false, 1000);
    await sb.ended;
    expect(sb.nativeId()).toBe(SESSION);
    expect(evsSwitched.some((e) => e.body.t === 'session.bound')).toBe(false);
    expect(evsSwitched.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toEqual([
      expect.objectContaining({ turnId: 'o:p-0001', error: expect.objectContaining({ code: 'conversation_cleared' }) }),
    ]);
    expect(evsSwitched.find((e) => e.body.t === 'notice')?.body).toMatchObject({
      code: 'other',
      message: expect.stringContaining(`switched to conversation ${NEXT}`),
    });
  });

  it('the transcript rewritten mid-turn: its last turn is read again, nothing of it is sent twice #OV-6', async () => {
    const m = machine();
    const s = await m.harness.open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: SESSION });
    const first = await collect(s, (evs) => evs.some((e) => e.body.t === 'item.started' && e.body.item.itemId === 'toolu_todo1'));
    // Rewritten (a new file in its place) without the line read last: the tail cannot resume after it.
    const last = JSON.parse(lines[cut - 1]!) as { uuid?: string };
    const rewritten = [...lines.slice(0, cut - 1), JSON.stringify({ ...last, uuid: 'rewritten-uuid' })];
    writeFileSync(`${m.path}.new`, rewritten.join('\n') + '\n');
    renameSync(`${m.path}.new`, m.path);
    const again = await collect(s, (evs) => evs.some((e) => e.body.t === 'notice'), 3000);
    await new Promise((r) => setTimeout(r, 200));
    appendFileSync(m.path, lines.slice(cut).join('\n') + '\n');
    const rest = await collect(s, completed);
    await s.close('test');
    const all = [...first, ...again, ...rest];
    const ids = (t: string) => all.filter((e) => e.body.t === t).map((e) => JSON.stringify(e.body));
    expect(ids('turn.started')).toHaveLength(1);
    for (const t of ['item.started', 'item.completed']) {
      const items = all.filter((e) => e.body.t === t).map((e) => (e.body as { item: { itemId: string } }).item.itemId);
      expect(new Set(items).size, t).toBe(items.length);
    }
    expect(ids('turn.completed')).toHaveLength(1);
  });

  it('reports the transcript model via session.ready for Claude Code and Codex (including turn_context before task_started), heals older cursors without model on reopen, and never duplicates on subsequent reopens #OV-6', async () => {
    // Claude Code: 1-turn transcript reports model from assistant line via session.ready.
    const cm = machine();
    appendFileSync(cm.path, lines.slice(cut).join('\n') + '\n');
    const cs = await cm.harness.open({ sessionKey: 'b-cc', generation: 1, cwd: '/', run, resume: SESSION });
    const cevs = await collect(cs, completed);
    await cs.close('test');
    expect(cevs.filter((e) => e.body.t === 'session.ready').map((e) => e.body)).toEqual([{ t: 'session.ready', nativeId: SESSION, model: 'claude-test-1' }]);

    // Codex: turn_context before task_started (primed on first adoption), then mid-session model switch,
    // then reopen from a legacy cursor (without model) heals immediately without a new turn,
    // then reopen from the updated cursor emits no duplicate session.ready.
    const base = tmp();
    const codexHome = join(base, 'codex');
    const dayDir = join(codexHome, 'sessions', '2026', '12', '06');
    mkdirSync(dayDir, { recursive: true });
    const cxId = '019a2470-1111-4000-8000-000000000001';
    const rollout = join(dayDir, `rollout-2026-12-06T00-00-00-${cxId}.jsonl`);
    const turn1 = [
      { timestamp: '2026-12-06T00:00:00.000Z', type: 'session_meta', payload: { id: cxId, cwd: CWD, originator: 'codex_cli_rs' } },
      { timestamp: '2026-12-06T00:00:00.500Z', type: 'turn_context', payload: { turn_id: 't1', model: 'codex-model-alpha', cwd: CWD } },
      { timestamp: '2026-12-06T00:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { timestamp: '2026-12-06T00:00:01.500Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm1', phase: 'final_answer', content: [{ type: 'Text', text: 'hello' }] } } },
      { timestamp: '2026-12-06T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } },
    ];
    writeFileSync(rollout, turn1.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const ps = () =>
      psText([
        { pid: 100, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
        { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: PID, ppid: 200, startSec: T, command: `codex resume ${cxId}` },
      ]);
    const observer = new Observer({ claudeConfigDirs: [], codexHomes: [codexHome], ps, herdr: 'off', scanMs: 30 });
    const cxHarness = new ObserveHarness({ name: 'observe-codex', kind: 'codex', observer, pace: { runningMs: 10, idleMs: 20, scanMs: 30 }, alive: () => true });
    stops.push(() => cxHarness.dispose());
    const cxRun = { harness: 'observe-codex', model: '', profile: 'default' };

    const s1 = await cxHarness.open({ sessionKey: 'b-cx', generation: 1, cwd: '/', run: cxRun, resume: cxId });
    const evs1 = await collect(s1, completed);
    // Primed turn_context before task_started emitted session.ready before turn.started.
    expect(evs1.find(event => event.body.t === 'session.bound')?.body).not.toHaveProperty('observe.typeAhead');
    const types1 = evs1.map((e) => e.body.t);
    expect(types1.indexOf('session.ready')).toBeGreaterThan(-1);
    expect(types1.indexOf('session.ready')).toBeLessThan(types1.indexOf('turn.started'));
    expect(evs1.filter((e) => e.body.t === 'session.ready').map((e) => e.body)).toEqual([{ t: 'session.ready', nativeId: cxId, model: 'codex-model-alpha' }]);

    // A second turn switches models mid-session.
    const turn2 = [
      { timestamp: '2026-12-06T00:01:00.000Z', type: 'turn_context', payload: { turn_id: 't2', model: 'codex-model-beta', cwd: CWD } },
      { timestamp: '2026-12-06T00:01:00.500Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't2', turn_attribution: { turn_trigger: 'background' } } },
      { timestamp: '2026-12-06T00:01:01.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't2' } },
    ];
    appendFileSync(rollout, turn2.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const evs2 = await collect(s1, completed);
    await s1.close('test');
    expect(evs2.filter((e) => e.body.t === 'session.ready').map((e) => e.body)).toEqual([{ t: 'session.ready', nativeId: cxId, model: 'codex-model-beta' }]);

    // Simulate a restart from a pre-fix cursor (no `model` field): heals immediately on reopen with no new turn.
    const lastCursor = cursorOf(evs2.at(-1)!);
    expect(lastCursor.model).toBe('codex-model-beta');
    const { model: _dropped, ...legacyCursor } = lastCursor;
    const sLegacy = await cxHarness.open({ sessionKey: 'b-cx', generation: 2, cwd: '/', run: cxRun, resume: cxId, options: { [OBSERVE_CURSOR_OPTION]: legacyCursor, [OBSERVE_REOPEN_OPTION]: true } });
    const healedEvs = await collect(sLegacy, (evs) => evs.some((e) => e.body.t === 'session.ready'), 1500);
    await sLegacy.close('test');
    expect(healedEvs.map((e) => e.body)).toEqual([{ t: 'session.ready', nativeId: cxId, model: 'codex-model-beta' }]);

    // Reopen from the healed cursor (which carries `model`): emits no duplicate session.ready.
    const sClean = await cxHarness.open({ sessionKey: 'b-cx', generation: 3, cwd: '/', run: cxRun, resume: cxId, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(healedEvs.at(-1)!), [OBSERVE_REOPEN_OPTION]: true } });
    const cleanEvs = await collect(sClean, () => false, 200);
    await sClean.close('test');
    expect(cleanEvs.filter((e) => e.body.t === 'session.ready')).toEqual([]);
  });

  it('observe-agy: adopts a herdr agy pane, reports transcript model, handles in-place status rewrites without duplicates, and stays read only #OV-3 #OV-6', async () => {
    const base = tmp();
    const agyHome = join(base, 'agy');
    const agyId = '33333333-4444-4555-8666-777777777777';
    const logsDir = join(agyHome, 'brain', agyId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const transcript = join(logsDir, 'transcript.jsonl');

    const step0 = { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-06T00:00:00Z', content: '<USER_REQUEST>\nCheck status\n</USER_REQUEST>' };
    const step1Running = { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', created_at: '2026-12-06T00:00:01Z', model: 'agy-model-alpha', thinking: 'Reading logs', tool_calls: [{ name: 'run_command', args: { CommandLine: '"echo ok"' } }] };
    const step2Running = { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-06T00:00:02Z', content: 'running...' };
    writeFileSync(transcript, [step0, step1Running, step2Running].map((l) => JSON.stringify(l)).join('\n') + '\n');

    const ps = () =>
      psText([
        { pid: 100, ppid: 1, startSec: T - 100, command: 'herdr' },
        { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: PID, ppid: 200, startSec: T, command: 'agy --model agy-model-alpha' },
      ]);
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [{ pane_id: 'w1:p1', terminal_id: 'term_agy', revision: 1, agent: 'agy', agent_status: 'working', cwd: CWD, agent_session: { agent: 'agy', kind: 'id', source: 'herdr:antigravity_cli', value: agyId } }],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') return JSON.stringify({ result: { process_info: { shell_pid: 200 } } });
      return undefined;
    };

    const observer = new Observer({ claudeConfigDirs: [], agyHomes: [agyHome], ps, herdrExec, scanMs: 30 });
    const agyHarness = new ObserveHarness({ name: 'observe-agy', kind: 'agy', observer, pace: { runningMs: 10, idleMs: 20, scanMs: 30 }, alive: () => true });
    stops.push(() => agyHarness.dispose());
    const agyRun = { harness: 'observe-agy', model: '', profile: 'default' };

    const s1 = await agyHarness.open({ sessionKey: 'b-ag', generation: 1, cwd: '/', run: agyRun, resume: agyId });
    const first = await collect(s1, (evs) => evs.some((e) => e.body.t === 'session.ready'));
    expect(first[0]!.body).toMatchObject({
      t: 'session.bound',
      nativeId: agyId,
      observe: { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' } },
    });
    expect(first.find((e) => e.body.t === 'session.ready')!.body).toEqual({ t: 'session.ready', nativeId: agyId, model: 'agy-model-alpha' });
    await expect(s1.startTurn('t1', [], agyRun)).rejects.toMatchObject({ code: 'input_unavailable' });

    // In-place rewrite (same inode): step 1 and step 2 flip RUNNING → DONE, and step 3 finishes the turn.
    const step1Done = { ...step1Running, status: 'DONE' };
    const step2Done = { ...step2Running, status: 'DONE', content: 'ok' };
    const step3Done = { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-06T00:00:03Z', model: 'agy-model-beta', content: 'Everything is healthy.' };
    writeFileSync(transcript, [step0, step1Done, step2Done, step3Done].map((l) => JSON.stringify(l)).join('\n') + '\n');

    const rest = await collect(s1, completed, 3000);
    await s1.close('test');

    const all = [...first, ...rest];
    // No duplicate turn.started, item.started, or reasoning after in-place rewrite replay.
    expect(all.filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    expect(all.filter((e) => e.body.t === 'item.started')).toHaveLength(1);
    expect(all.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'reasoning')).toHaveLength(1);
    expect(all.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'command')).toEqual([
      expect.objectContaining({ body: expect.objectContaining({ item: expect.objectContaining({ status: 'completed', result: expect.objectContaining({ preview: 'ok' }) }) }) }),
    ]);
    expect(all.find((e) => e.body.t === 'text.snapshot' && e.body.final)!.body).toMatchObject({ text: 'Everything is healthy.', final: true });
    expect(all.filter((e) => e.body.t === 'session.ready').map((e) => e.body)).toEqual([
      { t: 'session.ready', nativeId: agyId, model: 'agy-model-alpha' },
      { t: 'session.ready', nativeId: agyId, model: 'agy-model-beta' },
    ]);
    // Reopen from final cursor emits no duplicate turn/item/text/ready events.
    const s2 = await agyHarness.open({ sessionKey: 'b-ag', generation: 2, cwd: '/', run: agyRun, resume: agyId, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(all.at(-1)!) } });
    const afterReopen = await collect(s2, () => false, 200);
    await s2.close('test');
    expect(afterReopen.filter((e) => e.body.t !== 'session.bound')).toEqual([]);
  });

  it('observe-agy with pane input and cards: declares capabilities, surfaces File access card while working, suppresses feedback, surfaces unrecognised screen text, surfaces hand-opened trust, types and stops #OV-4 #OV-5', async () => {
    const base = tmp();
    const agyHome = join(base, 'agy-live');
    const agyId = '44444444-5555-4666-8777-888888888888';
    const logsDir = join(agyHome, 'brain', agyId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const transcript = join(logsDir, 'transcript.jsonl');
    const rule = '─'.repeat(70);

    const step0 = { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-06T00:00:00Z', content: '<USER_REQUEST>\nInspect file\n</USER_REQUEST>' };
    writeFileSync(transcript, JSON.stringify(step0) + '\n');

    let agentStatus: 'working' | 'blocked' | 'idle' = 'working';
    let screenText = [
      'File access',
      rule,
      '',
      'Read: /work/sample/secret.txt',
      '',
      'Allow access to this file?',
      '> 1. Yes, allow access',
      '  2. No, deny access',
      '',
      '  ↑/↓ Navigate · enter Confirm',
      'esc to cancel                                              sample-model · high',
    ].join('\n');
    const keysSent: string[] = [];
    const pasted: string[] = [];

    const ps = () =>
      psText([
        { pid: 100, ppid: 1, startSec: T - 100, command: 'herdr' },
        { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: PID, ppid: 200, startSec: T, command: 'agy' },
      ]);
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [{ pane_id: 'w1:p1', terminal_id: 'term_agy', revision: 1, agent: 'agy', agent_status: agentStatus, cwd: CWD, state_change_seq: 7, agent_session: { agent: 'agy', kind: 'id', source: 'herdr:antigravity_cli', value: agyId } }],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'list') return JSON.stringify({ panes: [{ pane_id: 'w1:p1', terminal_id: 'term_agy' }] });
      if (args[0] === 'pane' && args[1] === 'process-info') return JSON.stringify({ result: { process_info: { shell_pid: 200 } } });
      return undefined;
    };
    const paneHerdr = new PaneHerdr({
      exec: async (_p, args) => {
        if (args[0] === 'session' && args[1] === 'list') return { ok: true, stdout: JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] }) };
        if (args[0] === 'agent' && args[1] === 'list') return { ok: true, stdout: JSON.stringify({ result: { agents: [{ pane_id: 'w1:p1', agent: 'agy', agent_status: agentStatus }] } }) };
        if (args[0] === 'pane' && args[1] === 'list') return { ok: true, stdout: JSON.stringify({ panes: [{ pane_id: 'w1:p1', terminal_id: 'term_agy' }] }) };
        if (args[0] === 'pane' && args[1] === 'read') return { ok: true, stdout: screenText };
        if (args[0] === 'pane' && args[1] === 'send-text') {
          pasted.push(args[3]!);
          const clean = args[3]!.replace(/^\x1b\[200~|\x1b\[201~$/g, '');
          screenText = [rule, `> ${clean}`, rule, 'auto · sample-model · high'].join('\n');
          return { ok: true, stdout: '{}' };
        }
        if (args[0] === 'pane' && args[1] === 'send-keys') {
          keysSent.push(args[3]!);
          if (args[3] === 'enter' && pasted.length > 0) {
            const step2 = { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-06T00:00:05Z', content: '<USER_REQUEST>\nFollow up\n</USER_REQUEST>' };
            writeFileSync(transcript, readFileSync(transcript, 'utf8') + JSON.stringify(step2) + '\n');
            agentStatus = 'working';
            screenText = ['⣷  Working...', rule, '> ', rule, 'esc to cancel'].join('\n');
          } else {
            screenText = [rule, '> ', rule, '? for shortcuts'].join('\n');
          }
          return { ok: true, stdout: '{}' };
        }
        return { ok: true, stdout: '{}' };
      },
    });

    const observer = new Observer({ claudeConfigDirs: [], agyHomes: [agyHome], ps, herdrExec, scanMs: 25, input: 'pane' });
    const agyHarness = new ObserveHarness({
      name: 'observe-agy',
      kind: 'agy',
      observer,
      herdr: paneHerdr,
      pace: { runningMs: 10, idleMs: 20, scanMs: 25 },
      inputPace: { delayMs: [10, 10, 10], receiptMs: 1000, secondMs: 500 },
      cardsPace: { readEveryMs: 10, stableMs: 20, quietMs: 40 },
      alive: () => true,
    });
    stops.push(() => agyHarness.dispose());
    const agyRun = { harness: 'observe-agy', model: '', profile: 'default' };
    const inputOpt = { step: () => undefined, key: () => undefined, cards: () => true };

    const s = await agyHarness.open({ sessionKey: 'b-ag-cards', generation: 1, cwd: '/', run: agyRun, resume: agyId, options: { [INPUT_OPTION]: inputOpt } });
    // 1. Declares input: 'pane', answers: 'screen', interrupt: 'keys' and opens the File access card even though herdr reports `working`.
    const opened = await collect(s, (evs) => evs.some((e) => e.body.t === 'request.opened'), 3000);
    expect(opened[0]!.body).toMatchObject({
      t: 'session.bound',
      observe: { input: 'pane', answers: 'screen', interrupt: 'keys' },
    });
    const req = opened.find((e) => e.body.t === 'request.opened')!.body as Extract<HarnessEvent['body'], { t: 'request.opened' }>;
    expect(req).toMatchObject({ kind: 'tool_approval', title: 'Antigravity asks in herdr w1:p1: Allow access to this file?', allowedDecisions: ['allow_once', 'deny'] });

    // Answer the File access card with allow_once -> presses Enter.
    await s.respond(req.requestId, { kind: 'allow_once' });
    expect(keysSent).toEqual(['enter']);

    // Finish step 0 cleanly.
    const step1 = { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-06T00:00:02Z', content: 'Read complete.' };
    writeFileSync(transcript, readFileSync(transcript, 'utf8') + JSON.stringify(step1) + '\n');
    await collect(s, (evs) => evs.some((e) => e.body.t === 'turn.completed'), 2000);

    // 2. Feedback survey: even if herdr reports blocked, NEVER surfaced as a card or choiceless request.
    agentStatus = 'blocked';
    screenText = [" How's the CLI experience so far? Help us improve:", ' [1] Good  [2] Fine  [3] Bad  [0] Skip', '', '? for shortcuts'].join('\n');
    const fbEvs = await collect(s, () => false, 150);
    expect(fbEvs.filter((e) => e.body.t === 'request.opened')).toEqual([]);

    // 3. Unrecognised prompt (multi-select checkboxes): surfaces as choiceless request WITH screen lines as text.
    screenText = ['Question', rule, '', 'Question 1/1: Select modules', '', '> 1. [ ] Core', '  2. [ ] CLI', '', '  ↑/↓ Navigate · space Toggle'].join('\n');
    const unrec = await collect(s, (evs) => evs.some((e) => e.body.t === 'request.opened' && e.body.allowedDecisions.length === 0), 2000);
    const choiceless = unrec.find((e) => e.body.t === 'request.opened')!.body as Extract<HarnessEvent['body'], { t: 'request.opened' }>;
    expect(choiceless.allowedDecisions).toEqual([]);
    expect(choiceless.questions![0]!.text).toContain('Question 1/1: Select modules');

    // 4. Hand-opened folder-trust prompt is surfaced as a card (NEVER auto-answered!).
    keysSent.length = 0;
    screenText = ['Accessing workspace:', '', '/work/demo', '', 'Do you trust the contents of this project?', '', '> Yes, I trust this folder', '  No, exit', '', '  ↑/↓ Navigate · enter Confirm'].join('\n');
    const trustEvs = await collect(s, (evs) => evs.some((e) => e.body.t === 'request.opened' && e.body.allowedDecisions.includes('answer')), 2000);
    expect(trustEvs.find((e) => e.body.t === 'request.opened')!.body).toMatchObject({ kind: 'question', title: expect.stringContaining('Do you trust the contents of this project?') });
    expect(keysSent).toEqual([]);

    // 5. Typed input into idle agy box + interrupt on running turn (`esc to cancel`).
    agentStatus = 'idle';
    screenText = [rule, '> ', rule, '? for shortcuts'].join('\n');
    await collect(s, (evs) => evs.some((e) => e.body.t === 'request.resolved'), 1000);
    await s.startTurn('host-t2', [{ inputId: 'in2', ts: 1, origin: { kind: 'human', principal: { id: 'p', labels: ['owner'] }, evidence: 'verified', via: 'local' }, content: [{ type: 'text', text: 'Follow up' }] }], agyRun);
    await collect(s, (evs) => evs.some((e) => e.body.t === 'input.consumed' && e.body.turnId === 'host-t2'), 2000);
    keysSent.length = 0;
    await s.interrupt('host-t2');
    expect(keysSent).toEqual(['escape']);
    await s.close('test');
  });

  it('observe-codex with pane input, cards, and stop: declares capabilities, maps deferred task_started+UserMessage receipt, answers command approval, surfaces hand-opened trust & unrecognised dialog, and stops with Escape #OV-4 #OV-5 #OV-6', async () => {
    const base = tmp();
    const codexHome = join(base, 'codex-live');
    const dayDir = join(codexHome, 'sessions', '2026', '12', '06');
    mkdirSync(dayDir, { recursive: true });
    const cxId = '01000000-0000-7000-8000-000000000077';
    const rollout = join(dayDir, `rollout-2026-12-06T10-00-00-${cxId}.jsonl`);
    writeFileSync(
      rollout,
      [
        JSON.stringify({ timestamp: '2026-12-06T10:00:00.000Z', type: 'session_meta', payload: { id: cxId, cwd: CWD, timestamp: '2026-12-06T10:00:00.000Z', originator: 'codex-tui' } }),
        JSON.stringify({ timestamp: '2026-12-06T10:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'cx-t0' } }),
        JSON.stringify({ timestamp: '2026-12-06T10:00:01.100Z', type: 'turn_context', payload: { turn_id: 'cx-t0', model: 'sample-codex-model' } }),
        JSON.stringify({ timestamp: '2026-12-06T10:00:01.200Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cx-t0', item: { type: 'UserMessage', id: 'u0', content: [{ type: 'text', text: 'Initial check' }] } } }),
        JSON.stringify({ timestamp: '2026-12-06T10:00:02.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cx-t0', item: { type: 'AgentMessage', id: 'a0', phase: 'final_answer', content: [{ type: 'Text', text: 'Ready.' }] } } }),
        JSON.stringify({ timestamp: '2026-12-06T10:00:02.100Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'cx-t0' } }),
      ].join('\n') + '\n',
    );

    let agentStatus: 'working' | 'blocked' | 'idle' = 'idle';
    let screenText = ['\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m', '  sample-codex-model medium · ~/work/app', '  ← for agents · ? for shortcuts'].join('\n');
    const keysSent: string[] = [];
    const pasted: string[] = [];

    const ps = () =>
      psText([
        { pid: 100, ppid: 1, startSec: T - 100, command: 'herdr' },
        { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: PID, ppid: 200, startSec: T, command: `codex resume ${cxId}` },
      ]);
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [{ pane_id: 'w1:p3', terminal_id: 'term_cx', revision: 1, agent: 'codex', agent_status: agentStatus, cwd: CWD, state_change_seq: 11 }],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'list') return JSON.stringify({ panes: [{ pane_id: 'w1:p3', terminal_id: 'term_cx' }] });
      if (args[0] === 'pane' && args[1] === 'process-info') return JSON.stringify({ result: { process_info: { shell_pid: 200 } } });
      return undefined;
    };
    const paneHerdr = new PaneHerdr({
      exec: async (_p, args) => {
        if (args[0] === 'session' && args[1] === 'list') return { ok: true, stdout: JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] }) };
        if (args[0] === 'agent' && args[1] === 'list') return { ok: true, stdout: JSON.stringify({ result: { agents: [{ pane_id: 'w1:p3', agent: 'codex', agent_status: agentStatus }] } }) };
        if (args[0] === 'pane' && args[1] === 'list') return { ok: true, stdout: JSON.stringify({ panes: [{ pane_id: 'w1:p3', terminal_id: 'term_cx' }] }) };
        if (args[0] === 'pane' && args[1] === 'read') return { ok: true, stdout: screenText };
        if (args[0] === 'pane' && args[1] === 'send-text') {
          pasted.push(args[3]!);
          const clean = args[3]!.replace(/^\x1b\[200~|\x1b\[201~$/g, '');
          screenText = [`\x1b[1m›\x1b[0m ${clean}`, '  sample-codex-model medium · ~/work/app'].join('\n');
          if (agentStatus === 'working') screenText = `• Working (2s • esc to interrupt)\n${screenText}`;
          return { ok: true, stdout: '{}' };
        }
        if (args[0] === 'pane' && args[1] === 'send-keys') {
          keysSent.push(args[3]!);
          if (args[3] === 'enter' && pasted.length === 1 && agentStatus === 'idle') {
            // Codex writes task_started, turn_context, then UserMessage across separate lines!
            appendFileSync(
              rollout,
              [
                JSON.stringify({ timestamp: '2026-12-06T10:01:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'cx-t1' } }),
                JSON.stringify({ timestamp: '2026-12-06T10:01:00.050Z', type: 'turn_context', payload: { turn_id: 'cx-t1', model: 'sample-codex-model-2' } }),
                JSON.stringify({ timestamp: '2026-12-06T10:01:00.100Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cx-t1', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'Run checks' }] } } }),
              ].join('\n') + '\n',
            );
            agentStatus = 'blocked';
            screenText = [
              '• Running npm test',
              '  Would you like to run the following command?',
              '  $ npm test',
              '› 1. Yes, proceed (y)',
              "  2. Yes, and don't ask again for commands that start with `npm test` (p)",
              '  3. No, and tell Codex what to do differently (esc)',
              '  Press enter to confirm or esc to cancel',
            ].join('\n');
          } else if (args[3] === 'enter' && pasted.length === 2) {
            appendFileSync(rollout, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Check this too' } }) + '\n');
          } else {
            agentStatus = 'working';
            screenText = ['• Working (2s • esc to interrupt)', '› Ask Codex to do anything', '  sample-codex-model · ~/work/app'].join('\n');
          }
          return { ok: true, stdout: '{}' };
        }
        return { ok: true, stdout: '{}' };
      },
    });

    const observer = new Observer({ claudeConfigDirs: [], codexHomes: [codexHome], ps, herdrExec, scanMs: 25, input: 'pane' });
    const cxHarness = new ObserveHarness({
      name: 'observe-codex',
      kind: 'codex',
      observer,
      herdr: paneHerdr,
      pace: { runningMs: 10, idleMs: 20, scanMs: 25 },
      inputPace: { delayMs: [10, 10, 10], receiptMs: 1000, secondMs: 500 },
      cardsPace: { readEveryMs: 10, stableMs: 20, quietMs: 40 },
      alive: () => true,
    });
    stops.push(() => cxHarness.dispose());
    const cxRun = { harness: 'observe-codex', model: '', profile: 'default' };
    const inputOpt = { step: () => undefined, key: () => undefined, cards: () => true };

    const s = await cxHarness.open({ sessionKey: 'b-cx-cards', generation: 1, cwd: '/', run: cxRun, resume: cxId, options: { [INPUT_OPTION]: inputOpt } });
    const initial = await collect(s, (evs) => evs.some((e) => e.body.t === 'turn.completed'), 2000);
    expect(initial[0]!.body).toMatchObject({
      t: 'session.bound',
      nativeId: cxId,
      observe: { input: 'pane', answers: 'screen', interrupt: 'keys', typeAhead: true },
    });

    // 1. Type a prompt -> receipt matches across task_started + turn_context + UserMessage, maps to host-t1, and opens command approval card!
    await s.startTurn('host-t1', [{ inputId: 'in1', ts: 1, origin: { kind: 'human', principal: { id: 'p', labels: ['owner'] }, evidence: 'verified', via: 'local' }, content: [{ type: 'text', text: 'Run checks' }] }], cxRun);
    const turnEvs = await collect(s, (evs) => evs.some((e) => e.body.t === 'request.opened'), 3000);
    expect(turnEvs.some((e) => e.body.t === 'turn.started' && e.body.turnId === 'host-t1' && e.body.initiator === 'host')).toBe(true);
    expect(turnEvs.some((e) => e.body.t === 'input.consumed' && e.body.turnId === 'host-t1')).toBe(true);
    const req = turnEvs.find((e) => e.body.t === 'request.opened')!.body as Extract<HarnessEvent['body'], { t: 'request.opened' }>;
    expect(req).toMatchObject({ kind: 'tool_approval', title: 'Codex asks in herdr w1:p3: Would you like to run the following command?', allowedDecisions: ['allow_once', 'deny'] });

    // 2. Answer card -> presses Enter; then interrupt working turn -> presses Escape.
    keysSent.length = 0;
    await s.respond(req.requestId, { kind: 'allow_once' });
    expect(keysSent).toEqual(['enter']);
    keysSent.length = 0;
    await s.startTurn('host-ahead', [{ inputId: 'in2', ts: 2, origin: { kind: 'human', principal: { id: 'owner', labels: ['owner'] }, evidence: 'verified', via: 'local' }, content: [{ type: 'text', text: 'Check this too' }] }], cxRun);
    const ahead = await collect(s, completed, 2000);
    expect(ahead.filter(event => event.body.t === 'input.consumed').map(event => event.body)).toEqual([{ t: 'input.consumed', inputIds: ['in2'], turnId: 'host-ahead' }]);
    expect(ahead.at(-1)?.body).toMatchObject({ t: 'turn.completed', status: 'completed', turnId: 'host-ahead' });
    expect(keysSent).toEqual(['enter']);
    keysSent.length = 0;
    await s.interrupt('host-t1');
    expect(keysSent).toEqual(['escape']);

    // Finish turn and verify OV-6 reopen from final cursor emits no duplicates.
    appendFileSync(
      rollout,
      [
        JSON.stringify({ timestamp: '2026-12-06T10:01:03.000Z', type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'cx-t1' } }),
      ].join('\n') + '\n',
    );
    const endEvs = await collect(s, (evs) => evs.some((e) => e.body.t === 'turn.completed' && e.body.turnId === 'host-t1'), 2000);
    await s.close('test');

    const s2 = await cxHarness.open({ sessionKey: 'b-cx-cards', generation: 2, cwd: '/', run: cxRun, resume: cxId, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(endEvs.at(-1)!), [INPUT_OPTION]: inputOpt } });
    const afterReopen = await collect(s2, () => false, 200);
    await s2.close('test');
    expect(afterReopen.filter((e) => e.body.t !== 'session.bound')).toEqual([]);

    const resumed = await cxHarness.open({ sessionKey: 'b-cx-cards', generation: 3, cwd: '/', run: cxRun, resume: cxId, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(ahead.at(-1)!), [INPUT_OPTION]: inputOpt } });
    const remaining = await collect(resumed, completed, 500);
    await resumed.close('test');
    expect(remaining.filter(event => event.body.t !== 'session.bound').map(event => event.body.t)).toEqual(['turn.completed']);
  });

  it('never declares a live process exited when transiently unlisted while pid:startSec is still in ps, and still exits on PID reuse', async () => {
    const base = tmp();
    const c = claudeDir(base);
    const regPath = c.registry(PID, { sessionId: SESSION, cwd: CWD, procStartSec: T, status: 'busy' });
    const path = c.transcript(CWD, SESSION, []);
    appendFileSync(path, lines.slice(0, cut).join('\n') + '\n');
    let procStart = T;
    let procAlive = true;
    const ps = () =>
      procAlive
        ? psText([
            { pid: 100, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
            { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
            { pid: PID, ppid: 200, startSec: procStart, command: 'claude' },
          ])
        : psText([{ pid: 100, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' }]);
    const observer = new Observer({ claudeConfigDirs: [c.dir], ps, herdr: 'off', scanMs: 25 });
    const harness = new ObserveHarness({ name: 'observe-claude', observer, pace: { runningMs: 10, idleMs: 20, scanMs: 25 }, alive: () => procAlive });
    stops.push(() => harness.dispose());

    const s = await harness.open({ sessionKey: 'b-live-wait', generation: 1, cwd: '/', run, resume: SESSION });
    await collect(s, (evs) => evs.some((e) => e.body.t === 'turn.started'));

    // Exact pid:startSec stays alive in ps, but discovery transiently hides it (`notOurs`).
    writeFileSync(regPath, JSON.stringify({ ...JSON.parse(readFileSync(regPath, 'utf8')), entrypoint: 'sdk' }));
    await observer.scan();
    const duringBlip = await collect(s, () => false, 150);
    expect(duringBlip.filter((e) => e.body.t === 'turn.completed')).toEqual([]);

    // Registry recovers and turn finishes cleanly without any false process_exited.
    writeFileSync(regPath, JSON.stringify({ ...JSON.parse(readFileSync(regPath, 'utf8')), entrypoint: 'cli' }));
    appendFileSync(path, lines.slice(cut).join('\n') + '\n');
    const done = await collect(s, completed, 2000);
    expect(done.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toEqual([expect.objectContaining({ turnId: 'o:p-0001', status: 'completed' })]);

    // PID reuse: numeric PID is still alive (`procAlive = true`), but ps shows a new `startSec` -> old owner is gone.
    procStart = T + 500;
    await observer.scan();
    await collect(s, () => false, 1000);
    await s.ended;
  });

  it('ScreenWatch surfaces Claude Code dialogs even when herdr does not report blocked or turnOpen, passes cwd to PaneCards for outside-workspace file_change risk, and includes workspace/tab labels in whereLine #OV-5 #RQ-6', async () => {
    const base = tmp();
    const c = claudeDir(base);
    c.registry(PID, { sessionId: SESSION, cwd: '/workspace/app', procStartSec: T, status: 'idle' });
    const tPath = c.transcript('/workspace/app', SESSION, JSON.parse('[' + lines.slice(0, cut).concat(lines.slice(cut)).join(',') + ']'));
    const rule = '─'.repeat(70);
    const fence = '╌'.repeat(70);
    let screenText = [rule, ' Create file', ' ../../other/outside.txt', fence, '  1 hi', fence, ' Do you want to create outside.txt?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel'].join('\n');

    const ps = () =>
      psText([
        { pid: 100, ppid: 1, startSec: T - 100, command: 'herdr' },
        { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: PID, ppid: 200, startSec: T, command: 'claude' },
      ]);
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      // `agent list` omits `blocked` (reports idle, no detected blocked!).
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({ result: { agents: [{ pane_id: 'w1:p5', terminal_id: 't-5', workspace_id: 'ws-1', tab_id: 'tab-1', revision: 1, agent: 'claude', agent_status: 'idle', cwd: '/workspace/app' }] } });
      }
      if (args[0] === 'workspace' && args[1] === 'list') return JSON.stringify({ result: { workspaces: [{ workspace_id: 'ws-1', label: 'Backend' }] } });
      if (args[0] === 'tab' && args[1] === 'list') return JSON.stringify({ result: { tabs: [{ tab_id: 'tab-1', workspace_id: 'ws-1', label: 'API' }] } });
      if (args[0] === 'pane' && args[1] === 'process-info') return JSON.stringify({ result: { process_info: { shell_pid: 200 } } });
      return undefined;
    };
    const paneHerdr = new PaneHerdr({
      exec: async (_p, args) => {
        if (args[0] === 'session' && args[1] === 'list') return { ok: true, stdout: JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] }) };
        if (args[0] === 'agent' && args[1] === 'list') return { ok: true, stdout: JSON.stringify({ result: { agents: [{ pane_id: 'w1:p5', agent: 'claude', agent_status: 'idle' }] } }) };
        if (args[0] === 'pane' && args[1] === 'read') return { ok: true, stdout: screenText };
        return { ok: true, stdout: '{}' };
      },
    });
    const observer = new Observer({ claudeConfigDirs: [c.dir], ps, herdrExec, scanMs: 25, input: 'pane' });
    const harness = new ObserveHarness({
      name: 'observe-claude',
      kind: 'claude-code',
      observer,
      herdr: paneHerdr,
      pace: { runningMs: 10, idleMs: 12, scanMs: 25 },
      cardsPace: { readEveryMs: 25, stableMs: 30, quietMs: 40 },
      alive: () => true,
    });
    stops.push(() => harness.dispose());
    const s = await harness.open({ sessionKey: 'b-cc-watch', generation: 1, cwd: '/', run, resume: SESSION, options: { [INPUT_OPTION]: { step: () => undefined, key: () => undefined, cards: () => true } } });
    const evs = await collect(s, (e) => e.some((x) => x.body.t === 'request.opened'), 3000);
    expect(evs[0]!.body).toMatchObject({ t: 'session.bound', observe: { where: 'herdr default w1:p5 (Backend › API)' } });
    const req = evs.find((e) => e.body.t === 'request.opened')!.body as Extract<HarnessEvent['body'], { t: 'request.opened' }>;
    // Outside-workspace file_change detected via `cwd` passed into PaneCards -> elevated: true!
    expect(req).toMatchObject({ kind: 'file_change', risk: { writes: true, elevated: true }, title: expect.stringContaining('herdr w1:p5 (Backend › API)') });

    // Unrecognized checkbox dialog while idle & herdr not blocked (with idleMs < idleWatchMs!) -> surfaces as choiceless request with whereLine.
    screenText = ['Question', rule, '', 'Question 1/1: Select modules', '', '❯ 1. [ ] Core', '  2. [ ] CLI', '', '  Enter to confirm · Esc to cancel'].join('\n');
    const unrec = await collect(s, (e) => e.some((x) => x.body.t === 'request.opened' && x.body.allowedDecisions.length === 0), 2000);
    const choiceless1 = unrec.find((e) => e.body.t === 'request.opened' && e.body.allowedDecisions.length === 0)!.body as Extract<HarnessEvent['body'], { t: 'request.opened' }>;
    expect(choiceless1.questions![0]!.text).toContain('herdr default w1:p5 (Backend › API)');

    // Dismiss to idle, then show a second unrecognized dialog without any transcript growth -> gets a distinct requestId!
    screenText = [rule, '❯ ', rule, '? for shortcuts'].join('\n');
    await collect(s, (e) => e.some((x) => x.body.t === 'request.resolved' && x.body.requestId === choiceless1.requestId), 2000);
    screenText = ['Question', rule, '', 'Question 1/1: Select second', '', '❯ 1. [ ] Alpha', '  2. [ ] Beta', '', '  Enter to confirm · Esc to cancel'].join('\n');
    const unrec2 = await collect(s, (e) => e.some((x) => x.body.t === 'request.opened' && x.body.allowedDecisions.length === 0), 2000);
    const choiceless2 = unrec2.find((e) => e.body.t === 'request.opened' && e.body.allowedDecisions.length === 0)!.body as Extract<HarnessEvent['body'], { t: 'request.opened' }>;
    expect(choiceless2.requestId).not.toBe(choiceless1.requestId);
    await s.close('test');

    // Cursor-restored blocked request resolves promptly when !takesCards() and herdr is no longer blocked.
    screenText = [rule, '❯ ', rule, '? for shortcuts'].join('\n');
    const sNoCards = await harness.open({
      sessionKey: 'b-cc-nocards',
      generation: 1,
      cwd: '/',
      run,
      resume: SESSION,
      options: {
        [OBSERVE_CURSOR_OPTION]: { nativeId: SESSION, fileKey: fileKeyOf(SESSION, tPath), turnStart: 0, n: 0, blocked: { requestId: 'b:restored:1' } },
        [INPUT_OPTION]: { step: () => undefined, key: () => undefined, cards: () => false },
      },
    });
    const resNoCards = await collect(sNoCards, (e) => e.some((x) => x.body.t === 'request.resolved' && x.body.requestId === 'b:restored:1'), 2000);
    expect(resNoCards.some((e) => e.body.t === 'request.resolved' && e.body.requestId === 'b:restored:1')).toBe(true);
    await sNoCards.close('test');
  });

  it('switch and unbind safety across claude-code, codex, and agy: ends old session, refuses input without typing, keeps nativeId, and waits only on transient herdr outage', async () => {
    const base = tmp();
    const claude = claudeDir(join(base, 'cc'));
    const codexHome = join(base, 'codex');
    const agyHome = join(base, 'agy');
    const codexDay = join(codexHome, 'sessions', '2026', '12', '08');
    mkdirSync(codexDay, { recursive: true });

    const ccOld = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
    const ccNew = '5b1e0c2a-2222-4c2d-9e3f-0a1b2c3d4e5f';
    const cxOld = '01000000-0000-7000-8000-000000000801';
    const cxNew = '01000000-0000-7000-8000-000000000802';
    const agOld = '66666666-1111-4666-8666-000000000001';
    const agNew = '66666666-2222-4666-8666-000000000002';

    const ccOldPath = claude.transcript(CWD, ccOld, []);
    appendFileSync(ccOldPath, lines.slice(0, cut).join('\n') + '\n');
    claude.transcript(CWD, ccNew, [JSON.parse(lines[0]!)]);
    claude.registry(4101, { sessionId: ccOld, cwd: CWD, procStartSec: T, status: 'busy' });

    const writeCodexRollout = (id: string, openTurn: boolean) => {
      const p = join(codexDay, `rollout-2026-12-08T10-00-00-${id}.jsonl`);
      const rows = [
        { timestamp: '2026-12-08T10:00:00.000Z', type: 'session_meta', payload: { id, cwd: CWD, originator: 'codex_cli_rs' } },
        { timestamp: '2026-12-08T10:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: `t-${id.slice(-3)}` } },
        { timestamp: '2026-12-08T10:00:01.100Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: `t-${id.slice(-3)}`, item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'hi' }] } } },
        ...(openTurn ? [] : [{ timestamp: '2026-12-08T10:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: `t-${id.slice(-3)}` } }]),
      ];
      writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      return p;
    };
    const cxOldRollout = writeCodexRollout(cxOld, true);
    const cxNewRollout = writeCodexRollout(cxNew, false);

    for (const [id, status] of [
      [agOld, 'RUNNING'],
      [agNew, 'DONE'],
    ] as const) {
      const logs = join(agyHome, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      writeFileSync(
        join(logs, 'transcript.jsonl'),
        [
          { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-08T10:00:00Z', content: '<USER_REQUEST>\nHello\n</USER_REQUEST>' },
          { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status, created_at: '2026-12-08T10:00:01Z', content: status === 'RUNNING' ? 'working' : 'done' },
        ]
          .map((l) => JSON.stringify(l))
          .join('\n') + '\n',
      );
    }

    const ps = () =>
      psText([
        { pid: 100, ppid: 1, startSec: T - 100, command: 'herdr' },
        { pid: 201, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: 202, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: 203, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: 4101, ppid: 201, startSec: T, command: 'claude' },
        { pid: 4102, ppid: 202, startSec: T, command: `codex resume ${cxOld}` },
        { pid: 4103, ppid: 203, startSec: T, command: 'agy' },
      ]);

    let herdrAnswers = true;
    let agySession: string | undefined = agOld;
    let codexOpen: string[] = [cxOldRollout];
    let rev = 1;
    const sentToPane: string[] = [];

    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (!herdrAnswers) return undefined;
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              { pane_id: 'w1:p1', terminal_id: 'term_cc', revision: rev, agent: 'claude', agent_status: 'idle', cwd: CWD },
              { pane_id: 'w1:p2', terminal_id: 'term_cx', revision: rev, agent: 'codex', agent_status: 'idle', cwd: CWD },
              {
                pane_id: 'w1:p3',
                terminal_id: 'term_ag',
                revision: rev,
                agent: 'agy',
                // Working while its transcript's step runs (herdr's state is kept through an outage: an idle one would end that turn).
                agent_status: agySession === agOld ? 'working' : 'idle',
                cwd: CWD,
                ...(agySession ? { agent_session: { agent: 'agy', kind: 'id', source: 'herdr:antigravity_cli', value: agySession } } : {}),
              },
            ],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'list') {
        return JSON.stringify({
          panes: [
            { pane_id: 'w1:p1', terminal_id: 'term_cc' },
            { pane_id: 'w1:p2', terminal_id: 'term_cx' },
            { pane_id: 'w1:p3', terminal_id: 'term_ag' },
          ],
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') {
        const pane = args[args.indexOf('--pane') + 1];
        const shell_pid = pane === 'w1:p1' ? 201 : pane === 'w1:p2' ? 202 : 203;
        return JSON.stringify({ result: { process_info: { shell_pid } } });
      }
      return undefined;
    };
    const paneHerdr = new PaneHerdr({
      exec: async (_p, args) => {
        if (!herdrAnswers) return { ok: false, stdout: '' };
        if (args[0] === 'pane' && (args[1] === 'send-text' || args[1] === 'send-keys')) {
          sentToPane.push(`${args[1]}:${args[3]}`);
          return { ok: true, stdout: '{}' };
        }
        return { ok: true, stdout: '{}' };
      },
    });

    const observer = new Observer({
      claudeConfigDirs: [claude.dir],
      codexHomes: [codexHome],
      agyHomes: [agyHome],
      ps,
      herdrExec,
      openFiles: (pid) => (pid === 4102 ? { cwd: CWD, files: codexOpen } : undefined),
      scanMs: 25,
      input: 'pane',
    });

    const mkHarness = (name: string, kind: 'claude-code' | 'codex' | 'agy') => {
      const h = new ObserveHarness({ name, kind, observer, herdr: paneHerdr, pace: { runningMs: 10, idleMs: 20, scanMs: 25 }, alive: () => true });
      stops.push(() => h.dispose());
      return h;
    };
    const hCc = mkHarness('observe-claude', 'claude-code');
    const hCx = mkHarness('observe-codex', 'codex');
    const hAg = mkHarness('observe-agy', 'agy');
    const inputOpt = { step: () => undefined };
    const mkInput = (text: string) => [{ inputId: `in-${text}`, ts: 1, origin: { kind: 'human' as const, principal: { id: 'p', labels: ['owner'] }, evidence: 'verified' as const, via: 'local' }, content: [{ type: 'text' as const, text }] }];

    const sCc = await hCc.open({ sessionKey: 'k-cc', generation: 1, cwd: '/', run, resume: ccOld, options: { [INPUT_OPTION]: inputOpt } });
    const sCx = await hCx.open({ sessionKey: 'k-cx', generation: 1, cwd: '/', run: { harness: 'observe-codex', model: '', profile: 'default' }, resume: cxOld, options: { [INPUT_OPTION]: inputOpt } });
    const sAg = await hAg.open({ sessionKey: 'k-ag', generation: 1, cwd: '/', run: { harness: 'observe-agy', model: '', profile: 'default' }, resume: agOld, options: { [INPUT_OPTION]: inputOpt } });

    await Promise.all([
      collect(sCc, (e) => e.some((x) => x.body.t === 'turn.started')),
      collect(sCx, (e) => e.some((x) => x.body.t === 'turn.started')),
      collect(sAg, (e) => e.some((x) => x.body.t === 'turn.started')),
    ]);

    // Transient herdr outage: sessions stay alive (do NOT end!), keep their pane (herdrStale: never read-only),
    // and input is refused safely without typing, as a retryable agent_blocked (herdr did not show the pane).
    herdrAnswers = false;
    await observer.scan();
    await new Promise((r) => setTimeout(r, 80));
    await expect(sAg.startTurn('t-outage', mkInput('no-type'), run)).rejects.toMatchObject({ code: 'agent_blocked' });
    expect(sentToPane).toEqual([]);
    herdrAnswers = true;
    await observer.scan();

    // Case A: Switch to new proved conversations on all 3 harnesses -> old sessions end, keep old nativeId(), emit notice naming newId, and refuse input!
    claude.registry(4101, { sessionId: ccNew, cwd: CWD, procStartSec: T, status: 'idle' });
    codexOpen = [cxNewRollout];
    agySession = agNew;
    rev += 1;
    await observer.scan();

    const [ccEnd, cxEnd, agEnd] = await Promise.all([collect(sCc, () => false, 1000), collect(sCx, () => false, 1000), collect(sAg, () => false, 1000)]);
    await Promise.all([sCc.ended, sCx.ended, sAg.ended]);

    for (const [sess, oldId, newId, evs] of [
      [sCc, ccOld, ccNew, ccEnd],
      [sCx, cxOld, cxNew, cxEnd],
      [sAg, agOld, agNew, agEnd],
    ] as const) {
      expect(sess.nativeId()).toBe(oldId);
      expect(evs.some((e) => e.body.t === 'turn.completed' && e.body.error?.code === 'conversation_cleared')).toBe(true);
      expect(evs.find((e) => e.body.t === 'notice')?.body).toMatchObject({
        code: 'other',
        message: expect.stringContaining(`switched to conversation ${newId}`),
      });
      await expect(sess.startTurn('t-after-switch', mkInput('stale'), run)).rejects.toMatchObject({
        code: 'input_unavailable',
        message: expect.stringContaining(newId),
      });
    }
    expect(sentToPane).toEqual([]);

    // Case B: Re-open on the new conversations, then become CONFIRMED UNBOUND (stale registry / 2 codex rollouts / cleared herdr session):
    // all 3 old sessions end and refuse input with actionable words!
    rev += 1;
    await observer.scan();
    const sCc2 = await hCc.open({ sessionKey: 'k-cc2', generation: 1, cwd: '/', run, resume: ccNew, options: { [INPUT_OPTION]: inputOpt } });
    const sCx2 = await hCx.open({ sessionKey: 'k-cx2', generation: 1, cwd: '/', run: { harness: 'observe-codex', model: '', profile: 'default' }, resume: cxNew, options: { [INPUT_OPTION]: inputOpt } });
    const sAg2 = await hAg.open({ sessionKey: 'k-ag2', generation: 1, cwd: '/', run: { harness: 'observe-agy', model: '', profile: 'default' }, resume: agNew, options: { [INPUT_OPTION]: inputOpt } });
    await Promise.all([
      collect(sCc2, (e) => e.some((x) => x.body.t === 'session.bound')),
      collect(sCx2, (e) => e.some((x) => x.body.t === 'session.bound')),
      collect(sAg2, (e) => e.some((x) => x.body.t === 'session.bound')),
    ]);

    claude.registry(4101, { sessionId: ccNew, cwd: CWD, procStartSec: T - 900 }); // stale registry
    codexOpen = [cxOldRollout, cxNewRollout]; // 2 open rollouts
    agySession = undefined; // herdr cleared agent_session
    rev += 1;
    await observer.scan();

    const [ccUnb, cxUnb, agUnb] = await Promise.all([collect(sCc2, () => false, 1000), collect(sCx2, () => false, 1000), collect(sAg2, () => false, 1000)]);
    await Promise.all([sCc2.ended, sCx2.ended, sAg2.ended]);

    for (const [sess, evs] of [
      [sCc2, ccUnb],
      [sCx2, cxUnb],
      [sAg2, agUnb],
    ] as const) {
      expect(evs.find((e) => e.body.t === 'notice')?.body).toMatchObject({
        code: 'other',
        message: expect.stringContaining('left conversation without proving a new one'),
      });
      await expect(sess.startTurn('t-after-unbind', mkInput('stale'), run)).rejects.toMatchObject({
        code: 'input_unavailable',
        message: expect.stringContaining('not proved yet'),
      });
    }
    expect(sentToPane).toEqual([]);
  });

  it('startTurn() immediately after /clear (before scanMs poll fires) detects switch/unbind and refuses with input_unavailable and zero pane writes', async () => {
    const base = tmp();
    const claude = claudeDir(join(base, 'cc-fast'));
    const oldId = '5b1e0c2a-3333-4c2d-9e3f-0a1b2c3d4e5f';
    const newId = '5b1e0c2a-4444-4c2d-9e3f-0a1b2c3d4e5f';
    const oldPath = claude.transcript(CWD, oldId, []);
    appendFileSync(oldPath, lines.slice(0, cut).join('\n') + '\n');
    claude.transcript(CWD, newId, [JSON.parse(lines[0]!)]);
    claude.registry(4201, { sessionId: oldId, cwd: CWD, procStartSec: T, status: 'idle' });

    const ps = () =>
      psText([
        { pid: 100, ppid: 1, startSec: T - 100, command: 'herdr' },
        { pid: 201, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: 4201, ppid: 201, startSec: T, command: 'claude' },
      ]);
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({ result: { agents: [{ pane_id: 'w1:p1', terminal_id: 'term_1', revision: 1, agent: 'claude', agent_status: 'idle', cwd: CWD }] } });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') return JSON.stringify({ result: { process_info: { shell_pid: 201 } } });
      return undefined;
    };
    const paneWrites: string[] = [];
    const paneHerdr = new PaneHerdr({
      exec: async (_p, args) => {
        if (args[0] === 'pane' && (args[1] === 'send-text' || args[1] === 'send-keys')) {
          paneWrites.push(`${args[1]}:${args[3]}`);
        }
        return { ok: true, stdout: '{}' };
      },
    });

    // Long 4s scanMs poll so the periodic poll will NOT fire on its own.
    const observer = new Observer({ claudeConfigDirs: [claude.dir], ps, herdrExec, scanMs: 4000, input: 'pane' });
    const h = new ObserveHarness({ name: 'observe-claude', kind: 'claude-code', observer, herdr: paneHerdr, pace: { runningMs: 1000, idleMs: 4000, scanMs: 4000 }, alive: () => true });
    stops.push(() => h.dispose());
    const mkInput = (text: string) => [{ inputId: `in-${text}`, ts: 1, origin: { kind: 'human' as const, principal: { id: 'p', labels: ['owner'] }, evidence: 'verified' as const, via: 'local' }, content: [{ type: 'text' as const, text }] }];

    const s = await h.open({ sessionKey: 'k-fast', generation: 1, cwd: '/', run, resume: oldId, options: { [INPUT_OPTION]: { step: () => undefined } } });
    await collect(s, (e) => e.some((x) => x.body.t === 'session.bound'));

    // Terminal clears into newId BEFORE the 4s scanMs poll fires; do NOT call observer.scan() manually!
    claude.registry(4201, { sessionId: newId, cwd: CWD, procStartSec: T, status: 'idle' });
    await expect(s.startTurn('t-race', mkInput('hello'), run)).rejects.toMatchObject({
      code: 'input_unavailable',
      message: expect.stringContaining(newId),
    });
    expect(paneWrites).toEqual([]);
    // Loop was woken immediately and ends well before 4s!
    const endEvs = await collect(s, () => false, 1000);
    await s.ended;
    expect(endEvs.some((e) => e.body.t === 'turn.completed' && e.body.error?.code === 'conversation_cleared')).toBe(true);
  });

  it('survives ±1s startSec jitter, missing cursor reopen, and transient multiplexer miss; emits session.bound on explicit re-follow', async () => {
    const base = tmp();
    const c = claudeDir(base);
    c.registry(PID, { sessionId: SESSION, cwd: CWD, procStartSec: T, status: 'busy' });
    const path = c.transcript(CWD, SESSION, []);
    appendFileSync(path, lines.slice(0, cut).join('\n') + '\n');
    let jitter = 0;
    let aliveNow = true;
    const ps = () =>
      aliveNow
        ? psText([
            { pid: 100, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
            { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
            { pid: PID, ppid: 200, startSec: T + jitter, command: 'claude' },
          ])
        : psText([{ pid: 100, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' }]);

    const observer1 = new Observer({ claudeConfigDirs: [c.dir], ps, herdr: 'off', scanMs: 25 });
    const h1 = new ObserveHarness({ name: 'observe-claude', observer: observer1, pace: { runningMs: 10, idleMs: 20, scanMs: 25 }, alive: () => aliveNow });
    stops.push(() => h1.dispose());
    const s1 = await h1.open({ sessionKey: 'b-jitter', generation: 1, cwd: '/', run, resume: SESSION });
    const evs1 = await collect(s1, (e) => e.some((x) => x.body.t === 'turn.started'));
    const cur = cursorOf(evs1.at(-1)!);
    await s1.close('test');

    // 1. Reopen after restart with +1s ps lstart jitter: session stays alive (never falsely process_exited).
    jitter = 1;
    const observer2 = new Observer({ claudeConfigDirs: [c.dir], ps, herdr: 'off', scanMs: 25 });
    const h2 = new ObserveHarness({ name: 'observe-claude', observer: observer2, pace: { runningMs: 10, idleMs: 20, scanMs: 25 }, alive: () => aliveNow });
    stops.push(() => h2.dispose());
    const s2 = await h2.open({ sessionKey: 'b-jitter', generation: 2, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cur, [OBSERVE_REOPEN_OPTION]: true } });
    const meanwhile = await collect(s2, () => false, 180);
    expect(meanwhile.some((e) => e.body.t === 'turn.completed' && e.body.error?.code === 'process_exited')).toBe(false);
    await s2.close('test');

    // 2. Explicit re-follow (!reopen && cursor !== undefined) emits session.bound immediately after replay.
    const refollow = await h2.open({ sessionKey: 'b-refollow', generation: 1, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cur } });
    const refollowEvs = await collect(refollow, (e) => e.some((x) => x.body.t === 'session.bound'), 1000);
    expect(refollowEvs.some((e) => e.body.t === 'session.bound' && e.body.nativeId === SESSION)).toBe(true);
    await refollow.close('test');

    // 3. Reopen with OBSERVE_REOPEN_OPTION and missing cursor when process genuinely exited -> drains & ends process_exited.
    aliveNow = false;
    appendFileSync(path, lines.slice(cut).join('\n') + '\n');
    const observer3 = new Observer({ claudeConfigDirs: [c.dir], ps, herdr: 'off', scanMs: 25 });
    const h3 = new ObserveHarness({ name: 'observe-claude', observer: observer3, pace: { runningMs: 10, idleMs: 20, scanMs: 25 }, alive: () => aliveNow });
    stops.push(() => h3.dispose());
    const sNoCur = await h3.open({ sessionKey: 'b-nocur', generation: 2, cwd: '/', run, resume: SESSION, options: { [OBSERVE_REOPEN_OPTION]: true } });
    const noCurEvs = await collect(sNoCur, () => false, 1500);
    await (sNoCur as ObserveSession).ended;
    expect(noCurEvs.some((e) => e.body.t === 'turn.completed' && e.body.status === 'completed')).toBe(true);

    // 4. Bounded grace (3 consecutive scans) on transient multiplexer pane/session miss for agy:
    // 2 missing scans recover without ending; 3 missing scans confirm conversation_cleared.
    const agyHome = join(base, 'agy-mux');
    const agId = '77777777-1111-4777-8777-000000000001';
    const logs = join(agyHome, 'brain', agId, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(
      join(logs, 'transcript.jsonl'),
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-08T00:00:00Z', content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }) + '\n',
    );
    let paneSession: string | undefined = agId;
    let rev = 1;
    const psAg = () =>
      psText([
        { pid: 100, ppid: 1, startSec: T - 100, command: 'herdr' },
        { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: 4301, ppid: 200, startSec: T, command: 'agy' },
      ]);
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              {
                pane_id: 'w1:p1',
                terminal_id: 't1',
                revision: rev,
                agent: 'agy',
                agent_status: 'working',
                cwd: CWD,
                ...(paneSession ? { agent_session: { agent: 'agy', kind: 'id', value: paneSession } } : {}),
              },
            ],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') return JSON.stringify({ result: { process_info: { shell_pid: 200 } } });
      return undefined;
    };
    const agObs = new Observer({ claudeConfigDirs: [], agyHomes: [agyHome], ps: psAg, herdrExec, scanMs: 25 });
    const agHarness = new ObserveHarness({ name: 'observe-agy', kind: 'agy', observer: agObs, pace: { runningMs: 10, idleMs: 20, scanMs: 25 }, alive: () => true });
    stops.push(() => agHarness.dispose());
    const agRun = { harness: 'observe-agy', model: '', profile: 'default' };
    const sAg = await agHarness.open({ sessionKey: 'b-ag-grace', generation: 1, cwd: '/', run: agRun, resume: agId });
    await collect(sAg, (e) => e.some((x) => x.body.t === 'turn.started'));

    // Drop paneSession for 1 scan (< 3), then restore: session stays alive!
    paneSession = undefined;
    rev += 1;
    await agObs.scan();
    await new Promise((r) => setTimeout(r, 35));
    paneSession = agId;
    rev += 1;
    await agObs.scan();
    const stillAlive = await collect(sAg, () => false, 100);
    expect(stillAlive.some((e) => e.body.t === 'turn.completed')).toBe(false);

    // Drop paneSession persistently (>= 3 scans): confirmed unbind ends cleanly.
    paneSession = undefined;
    rev += 1;
    const endedUnbind = await collect(sAg, () => false, 1000);
    await (sAg as ObserveSession).ended;
    expect(endedUnbind.some((e) => e.body.t === 'turn.completed' && e.body.error?.code === 'conversation_cleared')).toBe(true);
  });
});
