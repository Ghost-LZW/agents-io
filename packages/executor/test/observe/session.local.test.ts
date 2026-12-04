import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessEvent, HarnessSession } from '@agents-io/protocol';
import { Observer } from '../../src/observe/observer.js';
import { OBSERVE_CURSOR_OPTION, ObserveHarness, type ObsCursor } from '../../src/observe/session.js';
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
      const s2 = await m.harness.open({ sessionKey: 'b1', generation: 2, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(all[k - 1]!) } });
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
    const s2 = await m.harness.open({ sessionKey: 'b1', generation: 2, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(seen.at(-1)!) } });
    const rest = await collect(s2, () => false, 2000);
    expect(rest.some((e) => e.body.t === 'turn.started')).toBe(false);
    expect(rest.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toEqual([expect.objectContaining({ turnId: 'o:p-0001', status: 'completed' })]);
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
    const s2 = await r.harness.open({ sessionKey: 'b1', generation: 2, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(seen.at(-1)!) } });
    const meanwhile = await collect(s2, () => false, 300);
    expect(meanwhile.filter((e) => e.body.t === 'turn.completed')).toEqual([]);
    m.state.psFails = false;
    appendFileSync(m.path, lines.slice(cut).join('\n') + '\n');
    const rest = await collect(s2, completed);
    expect(rest.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toEqual([expect.objectContaining({ turnId: 'o:p-0001', status: 'completed' })]);
    await s2.close('test');
  });

  it('reopened while its process is not bound (a registry file being rewritten), then after a `/clear` it missed: it waits, then follows the new conversation #OV-6', async () => {
    const m = machine();
    const s = await m.harness.open({ sessionKey: 'b1', generation: 1, cwd: '/', run, resume: SESSION });
    const seen = await collect(s, (evs) => evs.some((e) => e.body.t === 'turn.started'));
    await s.close('test');
    // The executor is down; the registry file names no session for a moment.
    const reg = m.c.registry(PID, { sessionId: SESSION, cwd: CWD, procStartSec: T, status: 'busy' });
    writeFileSync(reg, JSON.stringify({ ...JSON.parse(readFileSync(reg, 'utf8')), sessionId: undefined }));
    const r = m.restart();
    const s2 = await r.harness.open({ sessionKey: 'b1', generation: 2, cwd: '/', run, resume: SESSION, options: { [OBSERVE_CURSOR_OPTION]: cursorOf(seen.at(-1)!) } });
    const meanwhile = await collect(s2, () => false, 300);
    expect(meanwhile.filter((e) => e.body.t === 'turn.completed')).toEqual([]);
    // Then it is bound again, to the conversation a `/clear` started.
    const NEXT = '7c2f1d3b-2222-4d3e-8f40-1b2c3d4e5f60';
    m.c.transcript(CWD, NEXT, [JSON.parse(lines[0]!)]);
    m.c.registry(PID, { sessionId: NEXT, cwd: CWD, procStartSec: T, status: 'idle' });
    const after = await collect(s2, (evs) => evs.some((e) => e.body.t === 'session.bound' && e.body.nativeId === NEXT));
    expect(after.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toEqual([expect.objectContaining({ turnId: 'o:p-0001', error: expect.objectContaining({ code: 'conversation_cleared' }) })]);
    await s2.close('test');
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
});
