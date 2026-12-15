import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { EXEC_HOST_FEATURES, EXEC_LIMITS, type ExecEv, type ExecHello, type HarnessEvent } from '@agents-io/protocol';
import { Journal } from '../../src/journal.js';
import { DatabaseSync } from 'node:sqlite';
import { Hub, Lane, SqliteSessionLog } from '@agents-io/session';
import { origin, policy, until } from '../../../session/test/helpers.js';
import { FakeLink, enrolled } from '../../../../harness/remote/test/helpers.js';
import { RemoteHarness } from '../../../../harness/remote/src/session.js';
import { HostRuntime, type LinkPort } from '../../src/bindings.js';
import type { Instance } from '../../src/config.js';
import { PANE_OPTION, PaneHarness } from '../../src/pane/session.js';
import { fakeHerdr } from '../pane/helpers.js';
import { bid, run, quietLog, HOST_ID } from '../helpers.js';
import { Observer } from '../../src/observe/observer.js';
import { INPUT_OPTION, OBSERVE_CURSOR_OPTION, OBSERVE_REOPEN_OPTION, ObserveHarness, ObserveSession, isObsCursor, type ObsCursor } from '../../src/observe/session.js';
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
  const state = { screen: editor, keyed: '', keys: [] as string[], reads: 0, turn: 'host-original' as string | undefined, cards: true };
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
  function terminal() {
    const observer = new Observer({ claudeConfigDirs: [], codexHomes: [home], ps, herdrExec: fake, input: 'pane' });
    const herdr = new PaneHerdr({ exec: async (p, args) => ({ ok: true, stdout: await fake(p, args) }) });
    const harness = new ObserveHarness({ name: 'observe-codex', observer, herdr, alive: () => true,
      pace: { runningMs: 5, idleMs: 5, scanMs: 1000 }, cardsPace: { readEveryMs: 0, stableMs: 40, quietMs: 100 } });
    return { observer, harness };
  }
  async function start(cursor?: ObsCursor, reopen = true) {
    const { harness } = terminal();
    stops.push(() => harness.dispose());
    const before = state.reads;
    const session = await harness.open({ sessionKey: 'fixture', generation: 1, cwd: '/', resume: id,
      run: { harness: 'observe-codex', model: '', profile: 'default' },
      options: {
        [INPUT_OPTION]: { step() {}, key(cid: string) { state.keyed = cid; }, requestTurn: () => state.turn, cards: () => state.cards, keyed: (cid: string) => state.keyed === cid },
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
  return { state, write, append, start, terminal, home, path };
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

const reoffer = (live: { session: unknown }) => (live.session as { reofferQuestions(): void }).reofferQuestions();
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

it('re-offers a proven pending question unchanged under its journaled turn only when a host rebinds, never after its answer', async () => {
  const m = machine();
  const first = await m.start();
  const card = first.events.find(e => e.body.t === 'request.opened')!;
  const requestId = first.opened()[0]!.requestId;
  const live = await m.start(await first.stop());
  // A cold replay stays silent: a host that holds the request is not told again.
  expect(live.events.filter(e => e.body.t.startsWith('request.'))).toEqual([]);
  for (const rebind of [1, 2]) {
    reoffer(live);
    await vi.waitFor(() => expect(live.opened()).toHaveLength(rebind));
    expect(live.events.filter(e => e.body.t === 'request.opened').at(-1)).toMatchObject({ turnId: 'host-original', durability: 'durable', body: card.body });
  }
  await live.session.respond!(requestId, { kind: 'answer', answers: { answer: option } });
  expect(m.state.keys).toEqual(['enter']);
  reoffer(live);
  await settle();
  expect(live.opened()).toHaveLength(2);
  expect(live.events.filter(e => e.body.t === 'request.resolved')).toEqual([]);
});

it.each(['replied', 'keyed', 'owner', 'file'])('re-offers nothing after a %s change withdrew or settled the question', async control => {
  const m = machine();
  const first = await m.start();
  const old = first.opened()[0]!.requestId;
  const cursor = await first.stop();
  m.state.screen = '• Working (2s • esc to interrupt)\n› Ask Codex to do anything';
  if (control === 'replied') m.append(reply);
  if (control === 'keyed') m.state.keyed = 'r:' + old;
  if (control === 'owner') cursor.owner = 'pid:301:1796000002';
  if (control === 'file') {
    cursor.questions![0]!.requestId = old.replace(cursor.fileKey, 'different');
    cursor.fileKey = 'different';
  }
  const next = await m.start(cursor);
  expect(next.events.filter(e => e.body.t === 'request.resolved')).toHaveLength(1);
  reoffer(next);
  await settle();
  expect(next.opened()).toEqual([]);
});

it.each(['no journaled turn', 'no cards from the host'])('holds a pending question back while there is %s', async control => {
  const m = machine();
  const live = await m.start(await (await m.start()).stop());
  if (control === 'no journaled turn') m.state.turn = undefined;
  else m.state.cards = false;
  reoffer(live);
  await settle();
  expect(live.events).toEqual([]);
  m.state.turn = 'host-original';
  m.state.cards = true;
  reoffer(live);
  await vi.waitFor(() => expect(live.opened()).toHaveLength(1));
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
  if (['keyed', 'call', 'options', 'owner', 'file', 'turn'].includes(change)) {
    expect(next.events.filter(e => e.body.t === 'request.resolved')).toMatchObject([{
      body: { requestId: cursor.questions![0]!.requestId, by: 'runtime_cancelled', decision: null },
    }]);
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

it.each([editor, editor.replace(title, 'Another choice?'), '? 2 questions\n⇧← to answer'])(
  'gives a persistent unmatched editor only the blocked fallback after a reply (%#)', async screen => {
    const m = machine();
    const first = await m.start();
    m.append(reply);
    m.state.screen = screen;
    await vi.waitFor(() => expect(first.opened()).toHaveLength(2));
    const blocked = first.opened()[1]!;
    expect(blocked.allowedDecisions).toEqual([]);
    expect(blocked.questions?.[0]?.id).toBe('blocked');
    const cursor = await first.stop();
    const restored = await m.start(cursor);
    expect(restored.events).toEqual([]);
    m.state.screen = editor;
    m.append(...ask('next'));
    await vi.waitFor(() => expect(restored.opened()).toHaveLength(1));
    expect(restored.events.map(e => e.body)).toMatchObject([
      { t: 'request.resolved', requestId: blocked.requestId },
      { t: 'request.opened', allowedDecisions: ['answer'] },
    ]);
    expect(m.state.keys).toEqual([]);
  },
);

it('starts a fresh grace period even after a long blocked wait before the reply', async () => {
  const m = machine();
  const first = await m.start();
  await new Promise(resolve => setTimeout(resolve, 120));
  m.append(reply);
  await vi.waitFor(() => expect(first.events.at(-1)?.body.t).toBe('request.resolved'), { interval: 5 });
  const reads = m.state.reads;
  await vi.waitFor(() => expect(m.state.reads).toBeGreaterThan(reads + 1), { interval: 5 });
  m.state.screen = '• Working (2s • esc to interrupt)\n› Ask Codex to do anything';
  await new Promise(resolve => setTimeout(resolve, 120));
  expect(first.opened()).toHaveLength(1);
});

it('withdraws only pending ids on an owner change, even interrupted midway, preserving transcript counts', async () => {
  const m = machine();
  m.write(...turn('t1'), ...ask(), ...ask('second'), ...ask('third'));
  m.state.screen = '? 3 questions\n⇧← to answer';
  const first = await m.start();
  const ids = first.opened().map(b => b.requestId);
  m.append(reply);
  m.state.screen = '? 2 questions\n⇧← to answer';
  await vi.waitFor(() => expect(first.events.at(-1)?.body.t).toBe('request.resolved'));
  const cursor = await first.stop();
  cursor.owner = 'pid:301:1796000002';
  const second = await m.start(cursor, false);
  expect(second.events.map(e => e.body.t)).toEqual(['request.resolved', 'request.resolved', 'session.bound', 'request.opened', 'request.opened']);
  expect(second.events[0]).toMatchObject({ turnId: 'host-original', body: { requestId: ids[1], by: 'runtime_cancelled' } });
  const partial = (second.events[0]!.native as { obs: ObsCursor }).obs;
  await second.stop();
  const third = await m.start(partial);
  expect(third.events.map(e => e.body.t)).toEqual(['request.resolved', 'request.opened', 'request.opened']);
  expect(third.events[0]?.body).toMatchObject({ requestId: ids[2], by: 'runtime_cancelled' });
  const resumed = await third.stop();
  expect(resumed.n).toBe(cursor.n);
  m.append(event({ type: 'task_complete', turn_id: 't1' }));
  m.state.screen = '› Ask Codex to do anything';
  const final = await m.start(resumed);
  expect(final.events.map(e => e.body.t)).toEqual(['request.resolved', 'request.resolved', 'turn.completed']);
});

it.each(['applied', 'uncertain', 'terminal'])('recovers journaled keys after %s across restart and compaction', async outcome => {
  const m = machine();
  const live = await m.start();
  const opened = live.events.find(e => e.body.t === 'request.opened')!;
  const obs = (opened.native as { obs: ObsCursor }).obs;
  const requestId = live.opened()[0]!.requestId;
  const decision = { kind: 'answer' as const, answers: { answer: option } };
  await live.session.respond!(requestId, decision);
  await live.stop();
  expect(m.state.keys).toEqual(['enter']);
  const dir = tmp();
  const binding = bid('q');
  const esid = 'e_' + 'a'.repeat(26);
  const harness = 'observe-codex';
  let j = Journal.open(dir);
  j.append({ k: 'bind', bid: binding, esid, gen: 1, he: 1, harness, nativeId: id, open: { harness, run } });
  j.append({ k: 'ev', bid: binding, esid, gen: 1, x: 1, cls: 'A', e: opened, obs });
  expect(j.observeCursor(undefined, harness, id)?.questions).toEqual([]);
  j.append({ k: 'key', bid: binding, cid: m.state.keyed, key: 'enter' });
  if (outcome === 'applied') j.append({ k: 'res', bid: binding, cid: m.state.keyed, n: 1, ok: true, value: { state: 'applied' } });
  j.close();
  j = Journal.open(dir);
  if (outcome === 'applied') j.append({ k: 'rack', bid: binding, n: 1 });
  j.append({ k: 'ack', bid: binding, x: 1 });
  j.compact();
  j.close();
  j = Journal.open(dir);
  const cursor = j.observeCursor(j.bindings.get(binding), harness, id)!;
  expect(cursor.questions![0]!.state).toBe(outcome === 'applied' ? 'screen' : 'pending');
  expect(j.obsCursors.get(harness + ':' + id)).toEqual(cursor);
  expect(obs.questions![0]!.state).toBe('pending');
  if (!j.isKeyed(binding, m.state.keyed)) m.state.keyed = '';
  j.close();
  if (outcome === 'terminal') m.append(reply);
  const next = await m.start(cursor, false);
  await expect(next.session.respond!(requestId, decision)).rejects.toMatchObject({ code: 'stale_request' });
  expect(m.state.keys).toEqual(['enter']);
  const resolved = next.events.filter(e => e.body.t === 'request.resolved');
  if (outcome === 'applied') {
    expect(resolved).toEqual([]);
    const rebound = await next.stop();
    m.append(reply, event({ type: 'task_complete', turn_id: 't1' }));
    m.state.screen = '› Ask Codex to do anything';
    const last = await m.start(rebound);
    expect(last.events.map(e => e.body.t)).toEqual(['turn.completed']);
    expect((await m.start(await last.stop())).events).toEqual([]);
  } else if (outcome === 'terminal') {
    expect(resolved).toMatchObject([{ body: { requestId, decision: { answers: { answer: 'private reply' } } } }]);
  } else {
    expect(resolved).toMatchObject([{ body: { requestId, by: 'runtime_cancelled', decision: null } }]);
    expect(next.opened()[0]!.requestId).not.toBe(requestId);
  }
});

it('still recognizes the distinct synchronous Codex form after an async reply', async () => {
  const m = machine();
  const first = await m.start();
  m.append(reply);
  m.state.screen = '  Question 1/1 (1 unanswered)\n  Which color?\n\n  › Type your answer (optional)\n\n  enter to submit answer | esc to interrupt';
  await vi.waitFor(() => expect(first.opened()).toHaveLength(2));
  const sync = first.opened()[1]!;
  expect(sync.questions?.[0]?.text).toContain('Which color?');
  expect(sync.allowedDecisions).toContain('answer');
  expect(m.state.keys).toEqual([]);
});

it('never makes an async redraw a generic menu after the turn has cleared the queue', async () => {
  const m = machine();
  const first = await m.start();
  m.append(reply, event({ type: 'task_complete', turn_id: 't1' }));
  await vi.waitFor(() => expect(first.opened()).toHaveLength(2));
  expect(first.opened()[1]?.allowedDecisions).toEqual([]);
  expect(m.state.keys).toEqual([]);
});

it('keeps a different native session out of owner cancellation and restore', async () => {
  const m = machine();
  const first = await m.start();
  const cursor = await first.stop();
  cursor.nativeId = 'another-session';
  cursor.owner = 'pid:301:1796000002';
  const next = await m.start(cursor);
  expect(next.events.filter(e => e.body.t === 'request.resolved')).toEqual([]);
  expect(next.opened()[0]!.requestId).not.toBe(cursor.questions![0]!.requestId);
});

// Real open/outbox, executor journal and remote lane. Only the transport, terminal,
// earlier executor's missing hook and the clock of the due rule are synthetic.
it.each(['follow first', 'resume first', 'cold explicit open', 'cold concurrent open'])('recovers one existing ask on the first reconnect (%s) #RS-7', async order => {
  const m = machine();
  const dir = tmp();
  const file = join(tmp(), 'host.db');
  const log = new SqliteSessionLog();
  const hub = new Hub(log);
  const sessionKey = 'question-recovery';
  const events = (key = sessionKey, from = 0) => log.read(key, from);
  const target = 'observe-codex';
  const fired: number[] = [];
  const since = Date.now() - 7_380_000;
  const hostSide = () => {
    const db = new DatabaseSync(file);
    const harness = new RemoteHarness({ name: 'remote', launch: { machine: 'box-a', target }, kernel: { db, events }, log: quietLog(), openDeadlineMs: 2000 });
    const host = harness.host;
    host.publicUrl = 'http://fixture.invalid';
    return { db, host, harness };
  };
  const original = hostSide();
  const { machineId } = await enrolled(original.host);
  original.host.adoptObserved({ sessionKey, machineId, nativeId: id, harness: target, by: 'test' });
  const laneFor = (harness: RemoteHarness, recovery: boolean) => new Lane({
    sessionKey, hub, harness, observable: true, resume: machineId + '/' + id,
    policy: policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) }),
    ...(recovery ? {
      initialWaitState: () => ({ state: 'reminded' as const, waitingSince: since, reminderStage: 1, remindedAt: [since + 30_000], expiresAt: since + 86_400_000 }),
      requestScheduler: {
        nextMilestone: q => q.reminderStage < 2
          ? { action: 'deliver_steps' as const, at: q.waitingSince + 7_200_000, meta: { nextAction: 'remind' as const, nextActionAt: q.waitingSince + 7_200_000, nextReminderIndex: 2, expiresAt: since + 86_400_000 } }
          : { action: 'expire_park' as const, at: since + 86_400_000 },
        fireSteps: async q => {
          fired.push(q.reminderStage);
          return { delivered: true, state: 'reminded' as const, reminderStage: 2, remindedAt: [since + 30_000, Date.now()] };
        },
      },
    } : {}),
  });
  let releaseFollow!: () => void;
  const following = new Promise<void>(resolve => { releaseFollow = resolve; });
  let inFollow = false;
  const executor = (waitObserverReady?: () => Promise<void>, delayFollow = false) => {
    const { observer, harness } = m.terminal();
    if (delayFollow) {
      const open = harness.open.bind(harness);
      harness.open = async args => {
        inFollow = true;
        await following;
        return open(args);
      };
    }
    const instance: Instance = { name: target, kind: 'codex', mode: 'observe', run: {}, module: {} as never,
      env: {}, profiles: {}, options: {}, adapter: () => harness };
    const rt = new HostRuntime({ hostId: original.host.hostId, journal: Journal.open(dir), observer, waitObserverReady, log: quietLog(),
      config: { path: join(dir, 'config.json'), hosts: {}, instances: new Map([[target, instance]]), cwdRoots: [dir], defaultCwd: dir } });
    rt.settleOrphans();
    return rt;
  };
  async function connect({ host }: ReturnType<typeof hostSide>, rt: HostRuntime) {
    const link = new FakeLink(host, machineId);
    const welcome = host.register(link);
    if (welcome.t !== 'welcome') throw Error('expected welcome');
    if (host === original.host) welcome.features = welcome.features.filter(f => f !== EXEC_HOST_FEATURES.questionConfirm);
    const frames: ExecEv[] = [];
    let hello!: ExecHello;
    const port: LinkPort = {
      send(frame) {
        if (frame.t === 'hello') hello = frame;
        if (frame.t === 'ev') { frames.push(frame); host.event(link, frame); }
        if (frame.t === 'res') host.answer(link, frame);
      },
      close: (code, reason) => link.close(code, reason),
    };
    await rt.welcome(port, welcome);
    link.jid = hello.jid;
    link.instanceId = hello.instanceId;
    const resume = host.sync(link, hello)!;
    link.live = true;
    await rt.resume(resume);
    const send = link.send.bind(link);
    link.send = frame => {
      send(frame);
      if (frame.t === 'cmd') rt.command(frame);
      if (frame.t === 'ack') rt.ack(frame);
      if (frame.t === 'rack') rt.rack(frame);
    };
    host.becameLive(link);
    host.pump();
    return { link, frames, resume, disconnect() {
      host.flush();
      rt.detach(port);
      link.close(1000, 'fixture handover');
    } };
  }
  let rt = executor();
  let side = original;
  let connection = await connect(side, rt);
  let lane = laneFor(side.harness, false);
  const spec = { ...run, harness: 'remote' };
  let resumeScan!: () => void;
  const scan = new Promise<void>(resolve => { resumeScan = resolve; });
  const old = vi.spyOn(ObserveSession.prototype, 'reofferQuestions').mockImplementation(() => {});
  try {
    await lane.open(spec);
    const asks = () => events().filter(e => e.body.t === 'request.opened');
    await until(() => asks().length === 1);
    const ask = asks()[0]!;
    if (ask.body.t !== 'request.opened') throw Error('missing ask');
    const requestId = ask.body.requestId;
    const turnId = ask.turnId!;
    expect(turnId).toBe('o:t1');
    const binding = connection.frames.find(f => f.e.body.t === 'request.opened')!;
    const record = () => rt.journal.bindings.get(binding.bid)!;
    expect(record().openRequests.get(requestId)?.turnId).toBe(turnId);
    expect(record().obs?.questions).toMatchObject([{ requestId, state: 'pending' }]);
    lane.detach();
    await side.harness.detach();
    connection.disconnect();
    // The adopted turn is still open in the index, but no longer the foreground turn.
    const envelope = { harness: 'remote', generation: binding.gen, turnId, ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable' } as const;
    hub.append(sessionKey, { ...envelope, body: { t: 'turn.adopted', turnId, inputIds: [] } });
    hub.append(sessionKey, { ...envelope, body: { t: 'session.state', state: 'idle' } });
    hub.append(sessionKey, { ...envelope, turnId: 'B', body: { t: 'turn.started', turnId: 'B', inputIds: [], replyRoute: null } });
    hub.append(sessionKey, { ...envelope, turnId: 'B', body: { t: 'turn.completed', turnId: 'B', status: 'completed' } });
    expect(hub.snapshot(sessionKey).turn).toBeNull();
    side = hostSide();
    if (!order.startsWith('cold')) {
      connection = await connect(side, rt);
      lane = laneFor(side.harness, true);
      await lane.open(spec);
      expect(old).toHaveBeenCalledOnce();
      expect(record().gen).toBeGreaterThan(binding.gen);
      expect(record().he).toBe(side.host.hostEpoch);
      expect(connection.frames.filter(f => f.e.body.t === 'request.opened')).toHaveLength(0);
      expect(lane.isRequestAnswerable(requestId)).toBe(true);
      expect(lane.pendingRequest(requestId)).toMatchObject({ confirmed: false, turnId, waitingSince: since });
      expect(fired).toEqual([]);
      connection.disconnect();
    }
    old.mockRestore();
    await rt.stop({ handover: true });
    const concurrent = order === 'cold concurrent open';
    rt = executor(order === 'follow first' || concurrent ? undefined : () => scan, concurrent);
    expect(record().openRequests.get(requestId)?.turnId).toBe(turnId);
    if (order === 'follow first') {
      await rt.reopenObserved();
      expect(record().events.filter(e => e.x > binding.x && e.e.body.t === 'request.opened')).toEqual([]);
    }
    connection = await connect(side, rt);
    expect(connection.resume.bindings[binding.bid]).toBe('keep');
    if (order.startsWith('cold')) {
      if (concurrent) await until(() => inFollow);
      lane = laneFor(side.harness, true);
      const opening = lane.open(spec);
      if (concurrent) {
        await until(() => connection.link.frames('cmd').some(c => c.op === 'open'));
        releaseFollow();
      }
      await opening;
      if (concurrent) expect(record().esid).toBe(binding.esid);
      else expect(record().esid).not.toBe(binding.esid);
    } else {
      expect(connection.link.frames('cmd')).toEqual([]);
      expect(record().esid).toBe(binding.esid);
    }
    resumeScan();
    await until(() => fired.length > 0);
    const proofs = connection.frames.filter(f => f.e.body.t === 'request.opened');
    expect(proofs).toHaveLength(1);
    expect(proofs[0]).toMatchObject({ gen: record().gen, esid: record().esid, e: { turnId, confirmOnly: true, body: binding.e.body } });
    expect(lane.pendingRequest(requestId)).toMatchObject({ confirmed: true, openedAt: ask.ts, turnId, waitingSince: since });
    expect(lane.activeTurn()).toBeUndefined();
    expect(fired).toEqual([1]);
    expect(asks()).toHaveLength(1);
    expect(m.state.keys).toEqual([]);
    side.host.flush();
    expect(record().ackX).toBeGreaterThanOrEqual(proofs[0]!.x);
    const answer = () => lane.resolveRequest(requestId, { kind: 'answer', answers: { answer: option } }, origin('fake:alice'));
    expect(await answer()).toMatchObject({ ok: true });
    await until(() => m.state.keys.length > 0 && !record().openRequests.has(requestId));
    expect(await answer()).toMatchObject({ ok: false });
    expect(m.state.keys).toEqual(['enter']);
    expect(connection.link.frames('cmd').filter(c => c.op === 'respond')).toHaveLength(1);
    expect(asks()).toHaveLength(1);
    expect(fired).toEqual([1]);
  } finally {
    releaseFollow();
    resumeScan();
    old.mockRestore();
    lane.detach();
    await side.harness.detach();
    connection.disconnect();
    await rt.stop({ handover: true });
    if (side !== original) side.db.close();
    original.db.close();
    log.close();
  }
}, 10000);

it('defers a pane rebind before its reader exists until replay and a verified editor #RS-7', async () => {
  const m = machine();
  const first = await m.start();
  const cursor = await first.stop();
  const entry = cursor.questions![0]!;
  const requestId = entry.requestId = entry.requestId.replace(cursor.fileKey, id);
  const pane = 'w1:p3';
  let reads = 0;
  let ready = false;
  const fake = fakeHerdr({
    shellPid: 300,
    agents: () => [{ pane_id: pane, agent: 'codex', agent_status: 'blocked', agent_session: { kind: 'path', value: m.path, agent: 'codex' } }],
    screen: () => { reads++; return ready ? editor : editor.replace(option, 'unverified'); },
  });
  let start!: () => void;
  const gate = new Promise<void>(resolve => { start = resolve; });
  const harness = new PaneHarness('pane:codex', {
    settings: { herdr: 'auto', kinds: ['codex'], startTimeoutMs: 1000, default: 'headless', codexHomes: [m.home], closeExitedMs: false, closeWaitMs: 1000, closeIdleMs: false, maxOpenTabs: false },
    herdr: new PaneHerdr({ exec: async (p, args, timeout) => { await gate; return fake.exec(p, args, timeout); } }),
    launcher: {} as never, env: {}, alive: () => true, proc: () => ({ startSec: 1796000002, command: 'codex' }),
    held: async () => [], pace: { pollMs: 5, herdrMs: 10, runningMs: 5, idleMs: 5 }, cardsPace: { readEveryMs: 0, stableMs: 5000 },
  });
  stops.push(() => harness.dispose());
  const instance: Instance = { name: 'codex', kind: 'codex', env: {}, profiles: {}, options: {}, run: {}, launch: { codexHome: m.home }, module: {} as never, adapter: () => harness };
  const session = await harness.open({ sessionKey: 'pane-fixture', generation: 2, cwd: m.home, run: { ...run, harness: 'codex' },
    options: { [PANE_OPTION]: { pane: { start: 'turn' }, instance, hooks: {},
      follow: { cursor, nativeId: id, pid: 300, startSec: 1796000002, server: 'default', pane },
      input: { step() {}, key() {}, keyed: () => false, cards: () => true, requestTurn: (key: string) => key === requestId ? 'earlier-host-turn' : undefined } } },
  });
  const events: HarnessEvent[] = [];
  const pump = (async () => { for await (const e of session.events) events.push(e); })();
  reoffer({ session });
  reoffer({ session });
  expect(reads).toBe(0);
  start();
  await until(() => reads >= 3);
  const requests = () => events.filter(e => e.body.t.startsWith('request.'));
  expect(requests()).toEqual([]);
  ready = true;
  await until(() => requests().length > 0);
  await session.close('shutdown');
  await pump;
  expect(requests()).toMatchObject([{ confirmOnly: true, turnId: 'earlier-host-turn', body: { t: 'request.opened', requestId } }]);
  expect(fake.state.keys).toEqual([]);
});

it.each(['silent', 'unbound', 'keyed', 'owner', 'missing owner', 'file', 'call', 'turn', 'reply'])('guards a cold rebind with %s evidence #RS-7', async control => {
  const m = machine();
  const cursor = await (await m.start()).stop();
  const old = cursor.questions![0]!.requestId;
  if (control === 'unbound') m.state.turn = undefined;
  if (control === 'keyed') m.state.keyed = 'r:' + old;
  if (control === 'owner') cursor.owner = 'pid:301:1796000002';
  if (control === 'missing owner') delete cursor.owner;
  if (control === 'file') {
    cursor.questions![0]!.requestId = old.replace(cursor.fileKey, 'different');
    cursor.fileKey = 'different';
  }
  if (control === 'call') m.write(...turn('t1'), ...ask('other'));
  if (control === 'turn') m.write(...turn('t2'), ...ask());
  if (control === 'reply') m.append(reply);
  if (['keyed', 'owner', 'file', 'call', 'turn', 'reply'].includes(control)) m.state.screen = '• Working (2s • esc to interrupt)\n› Ask Codex to do anything';
  const cold = await m.start(cursor);
  const reads = m.state.reads;
  if (control !== 'silent') reoffer(cold);
  await until(() => m.state.reads > reads + 2);
  expect(cold.events.filter(e => e.confirmOnly)).toEqual([]);
  expect(cold.opened()).toEqual([]);
  expect(m.state.keys).toEqual([]);
});

it('joins pane follow to a kept binding after compaction and ignores transport reconnects #RS-7', async () => {
  const m = machine();
  const first = await m.start();
  const body = first.opened()[0]!;
  const obs = await first.stop();
  const requestId = body.requestId.replace(obs.fileKey, id);
  obs.questions![0]!.requestId = requestId;
  const dir = tmp();
  const binding = bid('q');
  const pane = 'w1:p3';
  const esid = 'e_' + 'a'.repeat(26);
  const seed = Journal.open(dir);
  seed.append({ k: 'launch', bid: binding, cid: 'original', uuid: id, server: 'default', pane, pid: 300, start: 1796000002, launchId: 'fixture', kind: 'codex' });
  seed.append({ k: 'bind', bid: binding, esid, gen: 1, he: 1, nativeId: id, harness: 'codex', open: { harness: 'codex', run, pane: { start: 'turn' } } });
  seed.append({ k: 'ev', bid: binding, esid, gen: 1, x: 1, cls: 'A', obs, e: { ts: Date.now(), turnId: 'issuer-A', level: 'primary', audience: 'status', durability: 'durable', body: { ...body, requestId } } });
  seed.append({ k: 'gen', bid: binding, gen: 4, he: 2 });
  seed.append({ k: 'ack', bid: binding, x: 1 });
  seed.compact();
  seed.close();
  let reads = 0;
  const fake = fakeHerdr({ shellPid: 300, screen: () => { reads++; return editor; },
    agents: () => [{ pane_id: pane, agent: 'codex', agent_status: 'blocked', agent_session: { kind: 'path', value: m.path, agent: 'codex' } }] });
  const instance: Instance = { name: 'codex', kind: 'codex', mode: 'pane', env: {}, profiles: {}, options: {}, run: {},
    launch: { codexHome: m.home, bin: '/fixture/codex' }, module: {} as never, adapter: () => m.terminal().harness };
  const rt = new HostRuntime({ hostId: HOST_ID, journal: Journal.open(dir), log: quietLog(),
    config: { path: join(dir, 'fixture'), hosts: {}, cwdRoots: [m.home], defaultCwd: m.home, instances: new Map([['codex', instance]]),
      pane: { herdr: 'auto', kinds: ['codex'], startTimeoutMs: 1000, default: 'headless', codexHomes: [m.home], closeExitedMs: false, closeWaitMs: 1000, closeIdleMs: false, maxOpenTabs: false } },
    pane: { herdr: new PaneHerdr({ exec: fake.exec }), launcher: {} as never, env: {}, alive: () => true,
      proc: () => ({ startSec: 1796000002, command: '/fixture/codex' }), held: async () => [], cardsPace: { readEveryMs: 0 },
      pace: { runningMs: 5, idleMs: 5, herdrMs: 20 } },
  });
  const proofs: ExecEv[] = [];
  const port: LinkPort = { send(f) { if (f.t === 'ev' && f.e.body.t === 'request.opened') proofs.push(f); }, close() {} };
  const reconnect = async (n: number, keep: boolean) => {
    rt.detach(port);
    await rt.welcome(port, { t: 'welcome', hostId: HOST_ID, v: 1, hostEpoch: 2, linkEpoch: n,
      features: ['respond', EXEC_HOST_FEATURES.questionConfirm], limits: { maxFrame: EXEC_LIMITS.maxFrame, window: EXEC_LIMITS.window } });
    await rt.resume({ t: 'resume', syncN: n, jidKnown: true, bindings: keep ? { [binding]: 'keep' } : {},
      acks: { [binding]: rt.journal.bindings.get(binding)!.lastX }, racks: {} });
  };
  try {
    rt.settleOrphans();
    await reconnect(1, false);
    await until(() => reads >= 3);
    expect(proofs).toEqual([]);
    await reconnect(2, true);
    await until(() => proofs.length > 0);
    expect(proofs).toMatchObject([{ gen: 4, esid, e: { confirmOnly: true, turnId: 'issuer-A', body: { requestId } } }]);
    await reconnect(3, true);
    const before = reads;
    await until(() => reads > before + 3);
    expect(proofs).toHaveLength(1);
    expect(fake.state.keys).toEqual([]);
    expect(fake.state.tabs).toEqual([]);
  } finally {
    rt.detach(port);
    await rt.stop({ handover: true });
  }
});
