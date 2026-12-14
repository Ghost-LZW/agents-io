import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import { Observer } from '../../src/observe/observer.js';
import { INPUT_OPTION, OBSERVE_CURSOR_OPTION, OBSERVE_REOPEN_OPTION, ObserveHarness, isObsCursor, type ObsCursor } from '../../src/observe/session.js';
import { PaneHerdr } from '../../src/pane/herdr.js';
import { psText, tmp } from './helpers.js';

const id = '01000000-0000-7000-8000-000000000077';
const title = 'Private choice?';
const option = 'Private option';
const editor = `${title}\n› 1. ${option}\n  2. Other\n\n enter submit   ⌃] skip   ⇧→ main prompt`;
const event = (payload: unknown) => ({ type: 'event_msg', payload });
const turn = (turn_id: string) => [event({ type: 'task_started', turn_id }), event({ type: 'user_message', message: 'start' })];
function ask(call = 'call_secret', label = option, count = 1) {
  const questions = Array.from({ length: count }, () => ({ title, options: [label] }));
  return [
    { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: call, arguments: JSON.stringify({ questions }) } },
    event({ type: 'item_completed', item: { type: 'AgentMessage', id: call, delivery: 'async', questions } }),
  ];
}
const reply = event({ type: 'user_message', message: `<send_user_message_question_reply>
${JSON.stringify([{ answer: 'private reply', question: title, questionItemId: JSON.stringify(['request_user_input_async', 'call_secret', 0]) }])}
</send_user_message_question_reply>` });
const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

function machine() {
  const home = tmp();
  const dir = join(home, 'sessions', '2026', '12', '06');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-12-06T10-00-00-${id}.jsonl`);
  const lines = (rows: unknown[]) => rows.map((row, i) => JSON.stringify({ timestamp: new Date(1796551200000 + i).toISOString(), ...row as object })).join('\n') + '\n';
  const write = (...rows: unknown[]) => writeFileSync(path, lines([{ type: 'session_meta', payload: { id, cwd: '/work', originator: 'codex-tui' } }, ...rows]));
  const append = (...rows: unknown[]) => appendFileSync(path, lines(rows));
  write(...turn('t1'), ...ask());
  const state = { screen: editor, keyed: '', keys: [] as string[], reads: 0 };
  const ps = () => psText([
    { pid: 100, ppid: 1, startSec: 1796000000, command: 'herdr' },
    { pid: 200, ppid: 100, startSec: 1796000001, command: '-zsh' },
    { pid: 300, ppid: 200, startSec: 1796000002, command: `codex resume ${id}` },
  ]);
  const fake = async (_p: string, args: readonly string[]) => {
    const pane = { pane_id: 'w1:p3', terminal_id: 'term_cx' };
    switch (args.slice(0, 2).join(' ')) {
      case 'session list': return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      case 'agent list': return JSON.stringify({ result: { agents: [{ ...pane, revision: 1, agent: 'codex', agent_status: 'blocked', cwd: '/work', state_change_seq: 11 }] } });
      case 'pane list': return JSON.stringify({ panes: [pane] });
      case 'pane process-info': return JSON.stringify({ result: { process_info: { shell_pid: 200 } } });
      case 'pane read': state.reads++; return state.screen;
      case 'pane send-keys': state.keys.push(args[3]!); return '{}';
      default: return '{}';
    }
  };
  async function start(cursor?: ObsCursor, reopen = true) {
    const observer = new Observer({ claudeConfigDirs: [], codexHomes: [home], ps, herdrExec: fake, input: 'pane' });
    const herdr = new PaneHerdr({ exec: async (p, args) => ({ ok: true, stdout: await fake(p, args) }) });
    const harness = new ObserveHarness({ name: 'observe-codex', observer, herdr, alive: () => true,
      pace: { runningMs: 5, idleMs: 5, scanMs: 1000 }, cardsPace: { readEveryMs: 0, stableMs: 10 } });
    stops.push(() => harness.dispose());
    const before = state.reads;
    const session = await harness.open({ sessionKey: 'fixture', generation: 1, cwd: '/', resume: id,
      run: { harness: 'observe-codex', model: '', profile: 'default' },
      options: {
        [INPUT_OPTION]: { step() {}, key() {}, cards: () => true, keyed: (cid: string) => state.keyed === cid },
        ...(cursor ? { [OBSERVE_CURSOR_OPTION]: JSON.parse(JSON.stringify(cursor)), [OBSERVE_REOPEN_OPTION]: reopen } : {}),
      },
    });
    const events: HarnessEvent[] = [];
    const pump = (async () => { for await (const e of session.events) events.push(e); })();
    await vi.waitFor(() => expect(state.reads).toBeGreaterThan(before + 2), { interval: 10 });
    return {
      events, session,
      opened: () => events.map(e => e.body).filter(b => b.t === 'request.opened'),
      async stop() {
        await session.close('test');
        await pump;
        return (events.at(-1)?.native as { obs: ObsCursor })?.obs;
      },
    };
  }
  return { state, write, append, start };
}

it('keeps the original answer target through three independent cold observer replays and a re-follow #OV-5 #OV-6', async () => {
  const m = machine();
  const first = await m.start();
  expect(first.opened()).toHaveLength(1);
  const request = first.opened()[0]!;
  let cursor = await first.stop();
  expect(isObsCursor(cursor)).toBe(true);
  expect(JSON.stringify(cursor)).not.toMatch(/Private|call_secret/);
  const entry = cursor.questions![0]!;
  expect(entry.requestId).toMatch(/^m:[a-z2-7]{8}:question:v2:[a-f0-9]{16}$/);
  expect(isObsCursor({ ...cursor, questions: [{ ...entry, requestId: entry.requestId.replace(':v2:', ':') }] })).toBe(false);
  expect(isObsCursor({ ...cursor, questions: [entry, entry] })).toBe(false);
  expect(isObsCursor({ ...cursor, questions: [{ ...entry, requestId: 'unrelated' }] })).toBe(false);
  for (const reopen of [true, false, true]) {
    const next = await m.start(cursor, reopen);
    expect(next.events.filter(e => e.body.t.startsWith('request.'))).toEqual([]);
    if (!reopen) {
      cursor = await next.stop();
      expect(cursor.questions?.[0]?.requestId).toBe(request.requestId);
    } else await next.stop();
  }
  const live = await m.start(cursor);
  await live.session.respond!(request.requestId, { kind: 'answer', answers: { answer: option } });
  expect(m.state.keys).toEqual(['enter']);
});

it('rehydrates before a terminal reply, preserves the replay count, and clears at turn end', async () => {
  const m = machine();
  const first = await m.start();
  const request = first.opened()[0]!;
  const cursor = await first.stop();
  m.state.screen = '• Working (2s • esc to interrupt)\n› Ask Codex to do anything';
  m.append(reply);
  const second = await m.start(cursor);
  expect(second.opened()).toEqual([]);
  expect(second.events.map(e => e.body)).toMatchObject([{ t: 'request.resolved', requestId: request.requestId, decision: { answers: { answer: 'private reply' } } }]);
  const answered = await second.stop();
  expect(JSON.stringify(answered)).not.toContain('private reply');
  m.state.screen = editor;
  m.append(event({ type: 'task_complete', turn_id: 't1' }), ...turn('t2'), ...ask());
  const third = await m.start(answered);
  expect(third.events.filter(e => e.body.t === 'turn.completed')).toHaveLength(1);
  expect(third.opened()).toHaveLength(1);
  expect(third.opened()[0]!.requestId).not.toBe(request.requestId);
  await expect(third.session.respond!(request.requestId, { kind: 'answer', answers: { answer: option } })).rejects.toMatchObject({ code: 'stale_request' });
  expect(m.state.keys).toEqual([]);
});

it.each(['call', 'options', 'keyed', 'legacy', 'owner', 'file', 'turn'])('never transfers an old answer on %s change', async change => {
  const m = machine();
  const first = await m.start();
  const old = first.opened()[0]!.requestId;
  const cursor = await first.stop();
  if (change === 'call') m.write(...turn('t1'), ...ask('new_call'));
  if (change === 'options') {
    m.write(...turn('t1'), ...ask('call_secret', 'Changed'));
    m.state.screen = editor.replace(option, 'Changed');
  }
  if (change === 'turn') m.write(...turn('t2'), ...ask());
  if (change === 'keyed') m.state.keyed = 'r:' + old;
  if (change === 'legacy') delete cursor.questions;
  if (change === 'owner') cursor.owner = 'pid:301:1796000002';
  if (change === 'file') {
    cursor.questions![0]!.requestId = old.replace(cursor.fileKey, 'different');
    cursor.fileKey = 'different';
  }
  expect(isObsCursor(cursor)).toBe(true);
  const next = await m.start(cursor);
  expect(next.opened()).toHaveLength(1);
  expect(next.opened()[0]!.requestId).not.toBe(old);
  if (['keyed', 'call', 'options'].includes(change)) {
    expect(next.events.filter(e => e.body.t === 'request.resolved')).toMatchObject([{ body: { requestId: old } }]);
  }
  await expect(next.session.respond!(old, { kind: 'answer', answers: { answer: option } })).rejects.toMatchObject({ code: 'stale_request' });
  expect(m.state.keys).toEqual([]);
  if (change === 'legacy') {
    const upgraded = await next.stop();
    expect((await m.start(upgraded)).opened()).toEqual([]);
  }
});

it('keeps identical prompts separate by index and tool call, including restart midway through opening the queue', async () => {
  const m = machine();
  m.write(...turn('t1'), ...ask('first', option, 2), ...ask('second'));
  m.state.screen = '? 3 questions\n⇧← to answer';
  const first = await m.start();
  const ids = first.opened().map(b => b.requestId);
  expect(new Set(ids).size).toBe(3);
  const partial = first.events.find(e => e.body.t === 'request.opened')!.native as { obs: ObsCursor };
  const full = await first.stop();
  const all = await m.start(full);
  expect(all.opened()).toEqual([]);
  await all.stop();
  const again = await m.start(partial.obs);
  expect(again.opened()).toHaveLength(2);
  expect(again.opened().map(b => b.requestId)).not.toContain(ids[0]);
});

it('never offers a delayed editor redraw as a generic menu after a terminal reply', async () => {
  const m = machine();
  const cursor = await (await m.start()).stop();
  m.append(reply);
  const live = await m.start(cursor);
  expect(live.opened()).toEqual([]);
  expect(live.events.map(e => e.body.t)).toEqual(['request.resolved']);
});

it('checks the transcript before pressing even when the next turn shows the same editor', async () => {
  const m = machine();
  const first = await m.start();
  const old = first.opened()[0]!.requestId;
  const live = await m.start(await first.stop());
  m.append(event({ type: 'task_complete', turn_id: 't1' }), ...turn('t2'), ...ask('new'));
  await expect(live.session.respond!(old, { kind: 'answer', answers: { answer: option } })).rejects.toMatchObject({ code: 'stale_request' });
  expect(m.state.keys).toEqual([]);
  await vi.waitFor(() => expect(live.opened()).toHaveLength(1));
  expect(live.events.filter(e => e.body.t === 'request.resolved')).toHaveLength(1);
});

it('persists screen dismissal and permits an identical new call in the same turn', async () => {
  const m = machine();
  const first = await m.start();
  const old = first.opened()[0]!.requestId;
  m.state.screen = '• Working (2s • esc to interrupt)\n› Ask Codex to do anything';
  await vi.waitFor(() => expect(first.events.some(e => e.body.t === 'request.resolved')).toBe(true));
  const cursor = await first.stop();
  expect(cursor.questions?.[0]?.state).toBe('screen');
  m.state.screen = editor;
  m.append(...ask('new_call'));
  const live = await m.start(cursor);
  expect(live.opened()).toHaveLength(1);
  expect(live.opened()[0]!.requestId).not.toBe(old);
});

it('replays from byte zero across identical calls in different turns without attaching to the earlier one', async () => {
  const m = machine();
  m.write(...turn('t0'), ...ask(), event({ type: 'task_complete', turn_id: 't0' }), ...turn('t1'), ...ask());
  const first = await m.start();
  const old = first.opened()[0]!.requestId;
  const cursor = await first.stop();
  delete cursor.turnKey;
  const next = await m.start({ ...cursor, turnStart: 0, n: 0 });
  expect(next.events.filter(e => e.body.t.startsWith('request.'))).toEqual([]);
  await next.session.respond!(old, { kind: 'answer', answers: { answer: option } });
  expect(m.state.keys).toEqual(['enter']);
});

it('an unanswered turn ending while offline resolves once and replays through its completion cursor', async () => {
  const m = machine();
  const first = await m.start();
  const old = first.opened()[0]!.requestId;
  const cursor = await first.stop();
  m.state.screen = '› Ask Codex to do anything';
  m.append(event({ type: 'task_complete', turn_id: 't1' }));
  const finished = await m.start(cursor);
  expect(finished.events.map(e => e.body)).toMatchObject([
    { t: 'request.resolved', requestId: old, decision: null }, { t: 'turn.completed' },
  ]);
  const next = await m.start(await finished.stop());
  expect(next.events).toEqual([]);
});
