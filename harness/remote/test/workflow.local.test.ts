import { describe, expect, it } from 'vitest';
import { execSrc, type ExecEv, type HarnessEvent } from '@agents-io/protocol';
import { ClaudeTranscriptParser } from '../../../packages/executor/src/observe/parse-claude.js';
import { RemoteSession } from '../src/session.js';
import { enrolled, FakeLink, hello, JID, JID2, newHost } from './helpers.js';

const sessionKey = 'test';
const esid = `e_${'c'.repeat(26)}`;
const itemId = 'toolu_W';
const turnId = 'o:first';
const detail = { kind: 'subagent', agentType: 'workflow', agentId: 'wf_run1', background: true };

function transcript(status = 'completed') {
  const parser = new ClaudeTranscriptParser({ fileKey: 'fixture', cwd: '/repo', now: () => 1700000000000 });
  const user = (uuid: string, content: unknown, extra = {}) => ({ type: 'user', uuid, message: { role: 'user', content }, ...extra });
  const events = [
    user('first', 'Survey', { promptId: 'first' }),
    { type: 'assistant', uuid: 'call', message: { id: 'msg', role: 'assistant', content: [{ type: 'tool_use', id: itemId, name: 'Workflow', input: { script: "export const meta = { name: 'survey', description: 'private' }" } }] } },
    user('result', [{ type: 'tool_result', tool_use_id: itemId, content: 'launched' }], { toolUseResult: { status: 'async_launched', runId: detail.agentId, summary: 'private' } }),
    { type: 'system', subtype: 'turn_duration', durationMs: 1000 },
    user('notification', `<task-notification><tool-use-id>${itemId}</tool-use-id><status>${status}</status><result>private</result></task-notification>`, { origin: { kind: 'task-notification' }, promptId: 'next' }),
  ].flatMap(line => parser.line(line));
  const [start, launch, terminal] = events.filter(event => event.itemId === itemId);
  const opened = events.find(event => event.body.t === 'turn.started')!;
  const ended = events.find(event => event.body.t === 'turn.completed')!;
  const next = events.find(event => event.body.t === 'turn.started' && event.turnId !== turnId)!;
  expect(start).toMatchObject({ body: { t: 'item.started', item: { detail: { run: 'running' } } } });
  expect(start).not.toHaveProperty('body.item.detail.agentId');
  expect(launch).toMatchObject({ turnId, itemId, body: { t: 'item.completed', item: { itemId, detail: { ...detail, run: 'running' } } } });
  expect(terminal).toMatchObject({ turnId, itemId, body: { t: 'item.completed', item: { itemId, detail: { ...detail, run: status } } } });
  expect(events.indexOf(ended)).toBeLessThan(events.indexOf(terminal!));
  expect(events.indexOf(terminal!)).toBeLessThan(events.indexOf(next));
  return { opened, start: start!, launch: launch!, ended, terminal: terminal!, next };
}

async function proxy() {
  const { host, log, db } = newHost();
  const { machineId } = await enrolled(host);
  const machine = host.machine('box-a')!;
  const { bid } = host.pin(sessionKey, 'claude-a', machine);
  let link = new FakeLink(host, machineId);
  link.connect(hello());
  host.setBinding(bid, { esid });
  function attach() {
    const session = new RemoteSession(host, bid, machine, sessionKey, 1, { db, events: log.events } as never, () => {}, false, undefined, true);
    session.setOpenBinding(esid);
    return session.events[Symbol.asyncIterator]();
  }
  let stream = attach();
  let cursor = 0;
  function send(event: HarnessEvent, overrides: Partial<ExecEv> = {}) {
    cursor = Math.max(cursor, overrides.x ?? cursor + 1);
    host.event(link, { t: 'ev', bid, esid, gen: 1, x: cursor, e: event, ...overrides });
    return execSrc(JID, bid, cursor);
  }
  async function drain() {
    const marker = send({ ts: 1, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'marker' } });
    const output: HarnessEvent[] = [];
    for (;;) {
      const event = (await stream.next()).value as HarnessEvent;
      const row = log.append(sessionKey, event);
      row.visibility = 'participants';
      if (event.src === marker) return output;
      output.push(event);
    }
  }
  function reconnect(lastX = cursor) {
    link.close(1000, 'offline');
    link = new FakeLink(host, machineId);
    const resume = link.connect(hello({ bindings: [{ bid, esid, gen: 1, lastX, ackX: 0, he: 1, floorN: 0, maxN: 0, turns: [] }] }));
    expect(resume?.jidKnown).toBe(lastX === cursor);
    cursor = lastX;
  }
  return { send, drain, reconnect, log, host, bid, replace: () => { stream = attach(); } };
}

describe('remote background Workflow #HX-4', () => {
  it.each(['completed', 'failed'])('delivers one %s after settlement across a reconnect', async status => {
    const { opened, start, launch, ended, terminal, next } = transcript(status);
    const { send, drain, reconnect } = await proxy();
    send(opened);
    send(start);
    send(launch);
    send(ended);
    const initial = await drain();
    expect(initial[1]).not.toHaveProperty('body.item.detail');
    expect(initial[2]).toHaveProperty('body.item.status', 'completed');
    expect(initial[2]).toHaveProperty('body.item.detail', { ...detail, run: 'running' });
    reconnect();
    send(terminal, { x: 3 });
    send({ ...terminal, body: { t: 'text.snapshot', final: true, text: 'stale' } });
    const src = send(terminal);
    send(terminal);
    send(next);
    send(terminal);
    const result = await drain();
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ ts: expect.any(Number), src, itemId, level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'item.completed', item: { itemId, type: 'subagent', title: 'Workflow', status, detail: { ...detail, run: status } } } });
    expect(result[1]).toMatchObject(next);
  });

  it.each(['Agent', 'Bash'] as const)('delivers one late %s end and strips the tool result, even across reconnect', async name => {
    const parser = new ClaudeTranscriptParser({ fileKey: 'fixture', cwd: '/repo', now: () => 1700000000000 });
    const user = (uuid: string, content: unknown, extra = {}) => ({ type: 'user', uuid, message: { role: 'user', content }, ...extra });
    const command = name === 'Bash';
    const toolUseResult = command ? { backgroundTaskId: 'job1' } : { status: 'async_launched', agentId: 'job1' };
    const input = command ? { command: 'sleep 3', run_in_background: true } : { prompt: 'review', subagent_type: 'worker', run_in_background: true };
    const parsed = [
      user('first', 'Survey', { promptId: 'first' }),
      { type: 'assistant', uuid: 'call', message: { id: 'msg', role: 'assistant', content: [{ type: 'tool_use', id: itemId, name, input }] } },
      user('result', [{ type: 'tool_result', tool_use_id: itemId, content: 'launched' }], { toolUseResult }),
      { type: 'system', subtype: 'turn_duration', durationMs: 1000 },
      user('notification', `<task-notification><tool-use-id>${itemId}</tool-use-id><task-id>job1</task-id><status>stopped</status><result>private result</result></task-notification>`, { origin: { kind: 'task-notification' }, promptId: 'next' }),
    ].flatMap(line => parser.line(line));
    const completed = parsed.filter(e => e.itemId === itemId && e.body.t === 'item.completed');
    expect(completed).toHaveLength(2);
    const [launch, end] = completed;
    const key = command ? 'execution' : 'detail';
    const identity = command ? { jobId: 'job1' } : { agentId: 'job1' };
    expect(launch).toMatchObject({ body: { item: { [key]: { ...identity, run: 'running' } } } });
    expect(end).toMatchObject({ body: { item: { [key]: { ...identity, run: 'killed' } } } });
    if (end?.body.t !== 'item.completed') throw new Error('missing end');
    const { send, drain, reconnect } = await proxy();
    send(parsed.find(e => e.body.t === 'turn.started')!);
    send(launch!);
    send(parsed.find(e => e.body.t === 'turn.completed')!);
    const before = await drain();
    expect(before[1]).toMatchObject({ body: { item: { [key]: { ...identity, run: 'running' } } } });
    reconnect();
    const item = end.body.item;
    const forged = command ? { execution: { ...item.execution, jobId: 'other' } } : { detail: { ...item.detail, agentId: 'other' } };
    send({ ...end, body: { t: 'item.completed', item: { ...item, ...forged } } } as HarnessEvent);
    const src = send(end);
    send(end);
    const after = await drain();
    expect(after).toMatchObject([{ src, body: { t: 'item.completed', item: { itemId, [key]: { ...identity, run: 'killed' } } } }]);
    expect(JSON.stringify(after)).not.toMatch(/private result|sleep 3|review/);
  });

  it('rejects mismatched identities and stale text, and reconstructs only the matching transition', async () => {
    const { opened, launch, ended, terminal } = transcript();
    const { send, drain } = await proxy();
    send(opened);
    send(launch);
    send({ ...launch, itemId: 'other', body: { t: 'item.completed', item: { itemId: 'other', type: 'command', title: 'unrelated', status: 'completed' } } });
    send(ended);
    await drain();
    if (terminal.body.t !== 'item.completed') throw new Error('missing terminal');
    const item = terminal.body.item;
    const altered = (fields: object) => ({ ...terminal, body: { t: 'item.completed' as const, item: { ...item, ...fields } } });
    for (const fields of [
      { itemId: 'other' }, { turnId: 'o:other' }, { turnId: undefined }, { parentItemId: 'outer' },
      { level: 'debug' }, { audience: 'internal' }, { durability: 'ephemeral' },
      { body: { ...terminal.body, turnId: 'o:next' } }, { body: { ...terminal.body, parentItemId: 'outer' } },
      { body: { t: 'notice', code: 'other', message: 'stale' } },
    ]) send({ ...terminal, ...fields } as HarnessEvent);
    for (const fields of [{ itemId: 'other' }, { type: 'command' }, { status: 'failed' }, { parentItemId: 'outer' }]) send(altered(fields));
    for (const fields of [{ agentId: 'wf_other' }, { agentType: 'agent' }, { background: false }, { run: 'running' }, { run: 'invalid' }]) {
      send(altered({ detail: { ...item.detail, ...fields } }));
    }
    send(terminal, { esid: `e_${'z'.repeat(26)}` });
    send(terminal, { gen: 0 });
    send(terminal, { gen: 2 });
    const malicious = altered({ title: 'secret', extra: 'secret', inputSummary: 'secret', result: { preview: 'secret' }, detail: { ...item.detail, prompt: { text: 'secret' }, extra: 'secret' } });
    Object.assign(malicious, { src: 'secret', native: 'secret', extra: 'secret' });
    Object.assign(malicious.body, { extra: 'secret' });
    const src = send(malicious);
    const output = await drain();
    expect(output).toHaveLength(1);
    expect(output[0]).toMatchObject({ src, body: { item: { detail: { ...detail, run: 'completed' } } } });
    expect(JSON.stringify(output)).not.toMatch(/secret|private/);
  });

  it.each(['missing', 'journal', 'binding', 'generation', 'session', 'visibility', 'duplicate', 'terminal', 'end', 'order', 'failed', 'process', 'replacement', 'newer'])('fails closed on %s evidence', async reason => {
    const { opened, launch, ended, terminal, next } = transcript();
    const { send, drain, log, host, bid, replace } = await proxy();
    send(opened);
    const src = send(launch);
    await drain();
    const prior = log.all(sessionKey).find(row => row.src === src)!;
    switch (reason) {
      case 'missing': prior.src = undefined; break;
      case 'journal': prior.src = execSrc(JID2, bid, 2); break;
      case 'binding': prior.src = execSrc(JID, `b_${'z'.repeat(26)}`, 2); break;
      case 'generation': prior.generation++; break;
      case 'session': prior.sessionKey = 'elsewhere'; break;
      case 'visibility': prior.visibility = 'operators'; break;
      case 'duplicate': log.append(sessionKey, prior); break;
      case 'terminal': log.append(sessionKey, terminal); break;
      case 'replacement': replace(); break;
    }
    const endSrc = send(ended, reason === 'end' ? { gen: 2 } : {});
    if (reason === 'newer') send(next);
    await drain();
    const settlement = log.all(sessionKey).find(row => row.src === endSrc)!;
    if (reason === 'order') settlement.src = src;
    if (reason === 'failed' && settlement.body.t === 'turn.completed') settlement.body.status = 'failed';
    if (reason === 'process') host.setBinding(bid, { esid: `e_${'z'.repeat(26)}` });
    send(terminal);
    expect(await drain()).toEqual([]);
  });

  it('accepts only an exact receipt after a newer turn, without reopening it or copying any result', async () => {
    const { opened, launch, ended, next, terminal } = transcript();
    const { send, drain, reconnect } = await proxy();
    send(opened);
    send(launch);
    send(ended);
    send(next);
    await drain();
    reconnect();
    send(terminal, { task: { launchX: 2, endX: 4 } });
    send(terminal, { task: { launchX: 1, endX: 3 } });
    send(terminal, { task: { launchX: 2, endX: 3 }, gen: 2 });
    expect(await drain()).toEqual([]);
    const task = { launchX: 2, endX: 3 };
    const src = send(terminal, { task });
    send(terminal, { task });
    const output = await drain();
    expect(output).toMatchObject([{ src, itemId, body: { item: { detail: { ...detail, run: 'completed' } } } }]);
    expect(output[0]).not.toHaveProperty('turnId');
    expect(JSON.stringify(output)).not.toContain('private');
  });

  it.each(['reuse', 'replacement', 'mismatch', 'end', 'rebind'])('rejects an otherwise valid task receipt after %s', async mode => {
    const { opened, launch, ended, next, terminal } = transcript();
    const { send, drain, replace, log, host, bid } = await proxy();
    send(opened);
    send(launch);
    send(ended);
    send(next);
    await drain();
    if (mode === 'reuse') send({ ...launch, turnId: next.turnId });
    if (mode === 'replacement') replace();
    if (mode === 'end') log.all(sessionKey)[2]!.src = execSrc(JID2, bid, 3);
    if (mode === 'rebind') host.setBinding(bid, { esid: `e_${'x'.repeat(26)}` });
    if (mode === 'mismatch' && terminal.body.t === 'item.completed') {
      (terminal.body.item.detail as { agentId: string }).agentId = 'different';
    }
    await drain();
    send(terminal, { task: { launchX: 2, endX: 3 } });
    expect(await drain()).toEqual([]);
  });

  it('settles an OpenCode job after intervening activity on the same session', async () => {
    const { opened, ended, next } = transcript();
    const { send, drain } = await proxy();
    const native = 'n:fixture:aed2b55ce91583042ffe9999';
    const event = (run: 'running' | 'completed'): HarnessEvent => ({
      ts: 1, turnId, itemId: native, durability: 'durable', level: 'detail', audience: 'commentary',
      body: { t: 'item.completed', item: {
        itemId: native, type: 'command', title: 'private command', status: 'completed',
        result: { preview: 'private output', truncated: false, isError: false },
        execution: { run, background: true, jobId: 'sh_job', ...(run === 'completed' ? { exitCode: 0, durationMs: 6700 } : {}) },
      } },
    });
    send(opened);
    send(event('running'));
    send(ended);
    send(next);
    send({ ...ended, turnId: next.turnId, body: { t: 'turn.completed', turnId: next.turnId!, status: 'completed' } });
    await drain();
    send(event('completed')); // An ordinary stale event has no receipt.
    expect(await drain()).toEqual([]);
    send(event('completed'), { task: { launchX: 2, endX: 3 } });
    const rows = await drain();
    expect(rows).toMatchObject([{ itemId: native, body: { item: { execution: { run: 'completed', jobId: 'sh_job', background: true, exitCode: 0, durationMs: 6700 } } } }]);
    expect(rows[0]?.turnId).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain('private');
  });

  it('bounds the turn without evicting evidence or rearming consumed IDs', async () => {
    const { opened, launch, terminal, ended } = transcript();
    const { send, drain } = await proxy();
    send(opened);
    send(launch);
    send(terminal);
    send(launch);
    if (launch.body.t !== 'item.completed') throw new Error('missing launch');
    for (let index = 1; index <= 256; index++) {
      const key = `toolu_${index}`;
      const item = { ...launch.body.item, itemId: key, detail: { ...detail, agentId: `opaque-${index}`, run: 'running' } };
      send({ ...launch, itemId: key, body: { t: 'item.completed', item } } as HarnessEvent);
    }
    send(ended);
    send(terminal);
    const result = await drain();
    expect(result.filter(event => event.itemId === itemId)).toHaveLength(2);
    expect(result.filter(event => event.body.t === 'item.completed')).toHaveLength(257);
    expect(result.at(-2)?.itemId).toBe('toolu_255');
  });

  it('invalidates live proof when the same journal rolls back', async () => {
    const { opened, launch, ended, terminal } = transcript();
    const { send, drain, reconnect } = await proxy();
    send(opened);
    send(launch);
    send(ended);
    await drain();
    reconnect(0);
    for (let index = 0; index < 4; index++) send({ ...terminal, body: { t: 'text.snapshot', text: 'stale', final: true } });
    send(terminal);
    expect(await drain()).toEqual([]);
  });

  it('does not admit a running item without typed identity and the current process', async () => {
    const { opened, launch, ended, terminal } = transcript();
    const { send, drain } = await proxy();
    send(opened);
    send(launch, { gen: 0 });
    send(launch, { esid: `e_${'z'.repeat(26)}` });
    if (launch.body.t !== 'item.completed') throw new Error('missing launch');
    const item = launch.body.item;
    for (const agentId of [undefined, '', 'wf_ bad', 'wf_' + 'a'.repeat(254)]) {
      send({ ...launch, body: { t: 'item.completed', item: { ...item, detail: { ...item.detail, agentId } } } } as HarnessEvent);
    }
    send(ended);
    send(terminal);
    expect(await drain()).toEqual([expect.objectContaining(opened), expect.objectContaining(ended)]);
  });

  it('keeps a pre-settlement completion on its own turn and ignores repeats', async () => {
    const { opened, launch, ended, terminal } = transcript();
    const { send, drain } = await proxy();
    send(opened);
    send(launch);
    send(launch);
    send(terminal);
    send(ended);
    send(terminal);
    const result = await drain();
    expect(result).toHaveLength(4);
    expect(result[2]).toMatchObject({ turnId, body: { item: { detail: { ...detail, run: 'completed' } } } });
    expect(result[3]).toMatchObject(ended);
  });
});
