import { describe, expect, it } from 'vitest';
import {
  ChannelAdapterFrame,
  ChannelHello,
  ChannelHostFrame,
  FrameDecoder,
  InboundEnvelope,
  SessionEvent,
  check,
  encodeFrame,
  errors,
  routeKey,
} from '../src/index.js';

const env = {
  v: 1,
  id: 'm1',
  channel: 'lark',
  account: 'bot1',
  conversation: { id: 'oc_1', kind: 'group' },
  sender: { channelUserId: 'u_1', evidence: 'platform_signed', declared: 'runner:a/run:1' },
  content: [{ type: 'text', text: 'hi' }],
  replyRoute: { channel: 'lark', account: 'bot1', conversationId: 'oc_1' },
};

describe('schemas', () => {
  it('accepts a valid envelope and rejects a bad one #PR-1', () => {
    expect(errors(InboundEnvelope, env)).toEqual([]);
    expect(check(InboundEnvelope, { ...env, v: 2 })).toBe(false);
    expect(check(InboundEnvelope, { ...env, sender: { channelUserId: 'x' } })).toBe(false);
  });

  it('validates session events #PR-1', () => {
    const e = {
      v: 1, sessionKey: 's', seq: 1, harness: 'claude-code', generation: 1, visibility: 'participants',
      ts: 1, level: 'primary', audience: 'answer', durability: 'durable',
      body: { t: 'text.snapshot', text: 'x', final: true },
    };
    expect(errors(SessionEvent, e)).toEqual([]);
    expect(check(SessionEvent, { ...e, body: { t: 'nope' } })).toBe(false);
  });

  it('validates bridge frames #PR-1', () => {
    expect(check(ChannelAdapterFrame, { v: 1, type: 'inbound', id: '1', envelope: env })).toBe(true);
    expect(check(ChannelHostFrame, { v: 1, type: 'send', id: '2', route: env.replyRoute, msg: { text: 'x' }, op: { operationId: 'o' } })).toBe(true);
    expect(check(ChannelHostFrame, { v: 1, type: 'shutdown' })).toBe(true);
  });

  it('accepts a hello that names optional methods this side does not know #PR-1', () => {
    const caps = {
      text: { maxChars: 4000, markdown: 'basic' },
      edit: true,
      buttons: true,
      media: { in: [], out: [] },
      voiceOut: 'none',
      threads: true,
      approvals: 'buttons',
      defaultTier: 'card',
      evidence: ['platform_signed'],
      declaresSender: true,
    };
    expect(check(ChannelHello, { adapterId: 'x', caps, methods: ['edit', 'react'] })).toBe(true);
  });
});

describe('wire', () => {
  it('round-trips frames across arbitrary chunking and skips garbage #PR-2', () => {
    const bad: string[] = [];
    const d = new FrameDecoder((l) => bad.push(l));
    const text = encodeFrame({ a: 1 }) + 'not json\n' + encodeFrame({ b: 'x\ny' });
    const out: unknown[] = [];
    for (const ch of text) out.push(...d.push(ch));
    expect(out).toEqual([{ a: 1 }, { b: 'x\ny' }]);
    expect(bad).toEqual(['not json']);
  });

  it('routeKey ignores reply target #PR-1', () => {
    expect(routeKey({ channel: 'c', account: 'a', conversationId: 'x', threadId: 't', replyToMessageId: 'm' })).toBe('c:a:x:t');
  });
});

describe('FrameDecoder line limit', () => {
  it('drops an oversized line, reports it once, and resumes at the next newline #PR-2', () => {
    const bad: [string, unknown][] = [];
    const d = new FrameDecoder((l, e) => bad.push([l, e]), { maxLineLength: 20 });
    const out: unknown[] = [];
    for (let i = 0; i < 10; i++) out.push(...d.push('x'.repeat(15)));
    out.push(...d.push('yyy\n' + encodeFrame({ a: 1 })));
    expect(out).toEqual([{ a: 1 }]);
    expect(bad).toHaveLength(1);
    expect(String(bad[0]![1])).toMatch(/exceeds 20/);
    expect(bad[0]![0].length).toBeLessThanOrEqual(200);
  });

  it('keeps lines at the limit and checks a complete long line too #PR-2', () => {
    const bad: string[] = [];
    const d = new FrameDecoder((l) => bad.push(l), { maxLineLength: 12 });
    expect(d.push('{"a":"1234"}\n{"a":"12345678"}\n{"b":2}\n')).toEqual([{ a: '1234' }, { b: 2 }]);
    expect(bad).toHaveLength(1);
  });
});

describe('FrameDecoder bytes', () => {
  it('keeps multi-byte characters split across chunks #PR-2', () => {
    const bytes = new TextEncoder().encode(encodeFrame({ t: '飞书' }));
    const d = new FrameDecoder();
    const out = [...d.push(bytes.slice(0, 9)), ...d.push(bytes.slice(9))];
    expect(out).toEqual([{ t: '飞书' }]);
  });
});

describe('host protocol', () => {
  it('a host rule may name the backend it is for (to); tables without it are unchanged #RT-1 #PR-1', async () => {
    const { Binding, BindingTable, HostRequestFrame } = await import('../src/index.js');
    const plain = { id: 'buttons', match: { actionPrefix: 'alpha:' }, on: 'host' };
    const routed = { ...plain, to: 'alpha' };
    expect(errors(Binding, plain)).toEqual([]);
    expect(errors(Binding, routed)).toEqual([]);
    expect(check(Binding, { ...plain, to: 1 })).toBe(false);
    expect(errors(Binding, { id: 'triage', match: { known: false }, on: 'context', agent: 'assistant', callout: { onFailure: 'host' }, to: 'beta' })).toEqual([]);
    const table = { version: '1', bindings: [plain], identities: [] };
    expect(errors(BindingTable, table)).toEqual([]);
    expect(errors(BindingTable, { ...table, bindings: [plain, { ...routed, id: 'to-alpha' }] })).toEqual([]);
    expect(check(HostRequestFrame, { v: 1, type: 'bindings.put', id: '1', table: { ...table, bindings: [routed] } })).toBe(true);
    expect(check(HostRequestFrame, { v: 1, type: 'bindings.put', id: '1', table: { ...table, bindings: [{ ...routed, to: {} }] } })).toBe(false);
    // A table without `to` carries no such key: old hosts and old daemons see the same value.
    expect('to' in plain).toBe(false);
  });

  it('a host rule may carry a tag, and an item and a matched rule of an explanation too; tables, items and explanations without it are unchanged #RT-1 #PR-1', async () => {
    const { Binding, BindingTable, HostRequestFrame, InboundItem, RouteExplanation } = await import('../src/index.js');
    const plain = { id: 'buttons', match: { channel: 'fake' }, on: 'host' };
    expect(errors(Binding, plain)).toEqual([]);
    expect(errors(Binding, { ...plain, tag: 'inbox' })).toEqual([]);
    expect(errors(Binding, { ...plain, to: 'alpha', tag: 'x'.repeat(128) })).toEqual([]);
    // The schema leaves a rule's tag open (a table may carry its own `tag` key on other rules, as before the
    // feature): the router checks it where it is a tag (router.test.ts). An item's and an explanation's is a string.
    for (const tag of ['', 'x'.repeat(129), 1, null, ['inbox'], { a: 1 }]) expect(check(Binding, { ...plain, on: 'dispatch', tag })).toBe(true);
    const table = { version: '1', bindings: [{ ...plain, tag: 'chat' }], identities: [] };
    expect(errors(BindingTable, table)).toEqual([]);
    expect(check(HostRequestFrame, { v: 1, type: 'bindings.put', id: '1', table })).toBe(true);
    expect(check(HostRequestFrame, { v: 1, type: 'bindings.put', id: '1', table: { ...table, bindings: [{ ...plain, on: 'dispatch', tag: 7 }] } })).toBe(true);
    const input = { inputId: 'in1', origin: { kind: 'human', principal: null, evidence: 'platform_signed', via: 'fake:default:c1', adapter: 'fake' }, content: env.content, replyRoute: env.replyRoute, channelContext: {} };
    const item = { cursor: 1, channelRef: 'channel:lark/m1', account: 'bot1', bindingId: 'buttons', input, envelope: env, receivedAt: 1 };
    expect(errors(InboundItem, item)).toEqual([]);
    expect(errors(InboundItem, { ...item, to: 'alpha', tag: 'inbox' })).toEqual([]);
    expect(check(InboundItem, { ...item, tag: 7 })).toBe(false);
    const explanation = { inputId: 'in1', tableVersions: ['1'], matched: [{ bindingId: 'buttons', source: 'config', on: 'host' }], principal: null, evidence: 'platform_signed' };
    expect(errors(RouteExplanation, explanation)).toEqual([]);
    expect(errors(RouteExplanation, { ...explanation, matched: [{ bindingId: 'buttons', source: 'config', on: 'host', to: 'alpha', tag: 'inbox' }] })).toEqual([]);
    expect(check(RouteExplanation, { ...explanation, matched: [{ bindingId: 'buttons', source: 'config', on: 'host', tag: {} }] })).toBe(false);
    // Without a tag there is no such key anywhere.
    expect('tag' in plain || 'tag' in item || 'tag' in explanation.matched[0]!).toBe(false);
  });

  it('blob.stat, blob.get and blob.put are host request frames with result schemas; a length over BLOB_FRAME_MAX_BYTES, a negative offset and an upload id over 64 characters are invalid #PR-1 #PB-6', async () => {
    const { BLOB_FRAME_MAX_BYTES, HOST_REQUEST_FRAME_TYPES, HOST_RESULT_VALUES, HostRequestFrame, HostBlobStatResult, HostBlobGetResult, HostBlobPutResult } = await import('../src/index.js');
    expect(BLOB_FRAME_MAX_BYTES).toBe(1024 * 1024);
    const ref = `sha256:${'a'.repeat(64)}`;
    const f = (type: string, rest: Record<string, unknown>) => ({ v: 1, type, id: '1', ...rest });
    for (const type of ['blob.stat', 'blob.get', 'blob.put'] as const) {
      expect(HOST_REQUEST_FRAME_TYPES).toContain(type);
      expect(HOST_RESULT_VALUES[type]).toBeDefined();
    }
    expect(errors(HostRequestFrame, f('blob.stat', { ref }))).toEqual([]);
    expect(check(HostRequestFrame, f('blob.stat', {}))).toBe(false);
    expect(errors(HostRequestFrame, f('blob.get', { ref }))).toEqual([]);
    expect(errors(HostRequestFrame, f('blob.get', { ref, offset: 0, length: BLOB_FRAME_MAX_BYTES }))).toEqual([]);
    expect(check(HostRequestFrame, f('blob.get', { ref, length: BLOB_FRAME_MAX_BYTES + 1 }))).toBe(false);
    expect(check(HostRequestFrame, f('blob.get', { ref, length: 0 }))).toBe(false);
    expect(check(HostRequestFrame, f('blob.get', { ref, offset: -1 }))).toBe(false);
    expect(check(HostRequestFrame, f('blob.get', { ref, offset: 1.5 }))).toBe(false);
    expect(errors(HostRequestFrame, f('blob.put', { base64: 'aGk=' }))).toEqual([]);
    expect(errors(HostRequestFrame, f('blob.put', { base64: 'aGk=', mime: 'text/plain', name: 'a.txt', part: { upload: 'u'.repeat(64), offset: 0, last: true } }))).toEqual([]);
    expect(check(HostRequestFrame, f('blob.put', { base64: 'aGk=', part: { upload: 'u'.repeat(65), offset: 0 } }))).toBe(false);
    expect(check(HostRequestFrame, f('blob.put', { base64: 'aGk=', part: { upload: '', offset: 0 } }))).toBe(false);
    expect(check(HostRequestFrame, f('blob.put', { base64: 'aGk=', part: { upload: 'u', offset: -1 } }))).toBe(false);
    expect(check(HostRequestFrame, f('blob.put', { part: { upload: 'u', offset: 0 } }))).toBe(false);
    // Results: a size or null; bytes with the whole size and the offset; a stored blob or the bytes received so far. No mime, no name.
    expect(errors(HostBlobStatResult, { size: 3 })).toEqual([]);
    expect(errors(HostBlobStatResult, null)).toEqual([]);
    expect(check(HostBlobStatResult, {})).toBe(false);
    expect(errors(HostBlobGetResult, { base64: 'aGk=', size: 2, offset: 0 })).toEqual([]);
    expect(check(HostBlobGetResult, { base64: 'aGk=' })).toBe(false);
    expect(errors(HostBlobPutResult, { ref, size: 2 })).toEqual([]);
    expect(errors(HostBlobPutResult, { upload: 'u', received: 2 })).toEqual([]);
    expect(check(HostBlobPutResult, { upload: 'u' })).toBe(false);
  });

  it('validates a binding table and host frames #PR-1', async () => {
    const { BindingTable, HostRequestFrame, HostEventFrame } = await import('../src/index.js');
    const table = {
      version: '1', onHostDown: 'suspend',
      bindings: [
        { id: 'owner-dm', match: { channel: 'lark-bot', conversationKind: 'dm', labels: ['owner'] }, on: 'dispatch', agent: 'assistant', session: 'main' },
        { id: 'xwo-buttons', match: { actionPrefix: 'xwo:' }, on: 'host' },
        { id: 'triage', match: { channel: 'mail', known: false }, on: 'context', agent: 'assistant', callout: { timeoutMs: 1500, onFailure: 'host' } },
      ],
      identities: [{ channel: 'lark-bot', channelUserId: 'on_x', principal: 'member:lzw', labels: ['owner'] }],
    };
    expect(errors(BindingTable, table)).toEqual([]);
    expect(check(BindingTable, { ...table, bindings: [{ id: 'x', match: {}, on: 'wake' }] })).toBe(false);
    const start = { v: 1, type: 'run.start', id: '1', runId: 'r1', agent: 'executor', input: [{ type: 'text', text: 'go' }] };
    expect(check(HostRequestFrame, start)).toBe(true);
    expect(check(HostRequestFrame, { ...start, overrides: { model: 'opus', effort: 'high', profile: 'restricted' } })).toBe(true);
    expect(check(HostRequestFrame, { ...start, overrides: {} })).toBe(true);
    expect(check(HostRequestFrame, { ...start, overrides: { model: 1 } })).toBe(false);
    expect(check(HostRequestFrame, { v: 1, type: 'bindings.put', id: '2', table })).toBe(true);
    expect(check(HostEventFrame, { v: 1, type: 'run.ended', runId: 'r1', sessionKey: 'run:r1', status: 'completed', exitCode: 0 })).toBe(true);
    const ended = { v: 1, type: 'run.ended', runId: 'r1', sessionKey: 'run:r1', status: 'timeout', exitCode: 124, durationMs: 1200, usage: { inputTokens: 10 } };
    expect(errors(HostEventFrame, ended)).toEqual([]);
    expect(check(HostEventFrame, { ...ended, status: 'killed' })).toBe(false);
  });

  it('validates ItemDetail (file and read, full and card-stripped), session.files frame, and SessionFilesAnswer #SI-4 #PR-1', async () => {
    const { CLIENT_FRAME_TYPES, ClientFrame, ItemDetail, SessionEvent, SessionFilesAnswer } = await import('../src/index.js');
    expect(CLIENT_FRAME_TYPES).toContain('session.files');
    expect(errors(ClientFrame, { v: 1, type: 'session.files', id: 'f1', sessionKey: 'main' })).toEqual([]);
    expect(check(ClientFrame, { v: 1, type: 'session.files', id: 'f1', sessionKey: '' })).toBe(false);
    expect(check(ClientFrame, { v: 1, type: 'session.files', id: 'f1', sessionKey: 'main', extra: true })).toBe(false);

    expect(
      errors(SessionFilesAnswer, {
        files: [
          { path: 'src/app.ts', changed: { added: 12, removed: 3 }, read: true, lastAt: 1700000000000, lastItemId: 'call_a1' },
          { path: '~/notes.md', read: true, lastAt: 1699999990000 },
        ],
        outside: 2,
        truncated: false,
      }),
    ).toEqual([]);
    expect(check(SessionFilesAnswer, { files: [{ path: 'a.ts', read: false, lastAt: 1 }], outside: 0, truncated: false })).toBe(false);
    expect(check(SessionFilesAnswer, { files: [{ path: 'a.ts', changed: { added: -1, removed: 0 }, lastAt: 1 }], outside: 0, truncated: false })).toBe(false);
    expect(check(SessionFilesAnswer, { files: [{ path: 'a.ts', changed: { added: 1.5, removed: 0 }, lastAt: 1 }], outside: 0, truncated: false })).toBe(false);
    expect(check(SessionFilesAnswer, { files: [], outside: -1, truncated: false })).toBe(false);
    expect(check(SessionFilesAnswer, { files: Array.from({ length: 501 }, (_, i) => ({ path: `f${i}.ts`, lastAt: i })), outside: 0, truncated: true })).toBe(false);

    expect(errors(ItemDetail, { kind: 'file', files: [{ path: 'src/app.ts', op: 'edit', added: 4, removed: 1 }] })).toEqual([]);
    expect(check(ItemDetail, { kind: 'file', files: [{ path: 'src/app.ts', op: 'edit', added: -2, removed: 0 }] })).toBe(false);
    expect(errors(ItemDetail, { kind: 'file', files: [{ op: 'create', added: 10, removed: 0 }], cut: true })).toEqual([]);
    expect(errors(ItemDetail, { kind: 'read', files: [{ path: 'src/app.ts', op: 'read' }, { op: 'search' }] })).toEqual([]);
    expect(check(ItemDetail, { kind: 'file', files: [{ path: 'a.ts', op: 'rename' }] })).toBe(false);
    expect(check(ItemDetail, { kind: 'read', files: [{ path: 'a.ts', op: 'edit' }] })).toBe(false);
    expect(check(ItemDetail, { kind: 'file', files: Array.from({ length: 101 }, (_, i) => ({ path: `f${i}.ts`, op: 'edit' })) })).toBe(false);

    const itemEv = {
      v: 1,
      sessionKey: 'main',
      seq: 5,
      ts: 1700000000000,
      generation: 1,
      harness: 'cc',
      level: 'detail',
      audience: 'commentary',
      durability: 'durable',
      visibility: 'participants',
      body: {
        t: 'item.completed',
        item: {
          itemId: 'c1',
          type: 'file_change',
          title: 'Edit: src/app.ts',
          status: 'completed',
          detail: { kind: 'file', files: [{ path: 'src/app.ts', op: 'edit', added: 5, removed: 2 }] },
        },
      },
    };
    expect(errors(SessionEvent, itemEv)).toEqual([]);
  });

  it('validates self-wake timer schemas, additive ScheduleView pause fields, and disjoint client/host frames #PR-1', async () => {
    const {
      CLIENT_FRAME_TYPES,
      ClientFrame,
      HOST_REQUEST_FRAME_TYPES,
      HOST_RESULT_VALUES,
      HostRequestFrame,
      LISTEN_LIMITS,
      ListenTimer,
      ListenTimerAddRequest,
      ListenTimerPauseRequest,
      ListenTimerResumeRequest,
      ListenTimerState,
      SchedulePauseResult,
      ScheduleResumeResult,
      ScheduleView,
      TimerCancelResult,
      TimerPauseReason,
      TimerPauseResult,
      TimerResumeResult,
      TimersListAnswer,
    } = await import('../src/index.js');

    expect(LISTEN_LIMITS.maxTimersPerTarget).toBe(16);
    expect(LISTEN_LIMITS.minTimerDelayMs).toBe(60_000);
    expect(LISTEN_LIMITS.maxConsecutiveSelfWakes).toBe(5);

    // Disjointness between CLIENT_FRAME_TYPES and HOST_REQUEST_FRAME_TYPES.
    const clientSet = new Set<string>(CLIENT_FRAME_TYPES);
    const hostSet = new Set<string>(HOST_REQUEST_FRAME_TYPES);
    for (const t of hostSet) expect(clientSet.has(t)).toBe(false);

    for (const t of ['listen.timer.pause', 'listen.timer.resume'] as const) {
      expect(CLIENT_FRAME_TYPES).toContain(t);
      expect(hostSet.has(t)).toBe(false);
    }
    for (const t of ['timers.list', 'timer.pause', 'timer.resume', 'timer.cancel', 'schedule.pause', 'schedule.resume'] as const) {
      expect(HOST_REQUEST_FRAME_TYPES).toContain(t);
      expect(clientSet.has(t)).toBe(false);
      expect(HOST_RESULT_VALUES[t]).toBeDefined();
    }

    // ListenTimerState and TimerPauseReason
    for (const s of ['armed', 'paused', 'fired', 'cancelled']) expect(check(ListenTimerState, s)).toBe(true);
    expect(check(ListenTimerState, 'expired')).toBe(false);
    for (const r of ['owner', 'self_wake_limit']) expect(check(TimerPauseReason, r)).toBe(true);
    expect(check(TimerPauseReason, 'other')).toBe(false);

    // Additive ListenTimer fields (old and new shapes both valid)
    const baseTimer = { id: 'lt_1', target: 's:main', fireAt: 2000, note: 'check build', state: 'armed', createdAt: 1000, madeBy: 'session:s:main' };
    expect(errors(ListenTimer, baseTimer)).toEqual([]);
    const pausedTimer = { ...baseTimer, state: 'paused', pausedAt: 1500, pauseReason: 'self_wake_limit', deliveredAt: 2100, deliveryError: 'session_ended' };
    expect(errors(ListenTimer, pausedTimer)).toEqual([]);
    expect(check(ListenTimer, { ...baseTimer, pauseReason: 'invalid' })).toBe(false);

    // ListenTimerAdd: optional target, delayMs minimum 0
    expect(errors(ListenTimerAddRequest, { delayMs: 0, note: 'now' })).toEqual([]);
    expect(errors(ListenTimerAddRequest, { target: 's:main', delayMs: 60_000, note: 'later' })).toEqual([]);
    expect(check(ListenTimerAddRequest, { delayMs: -1, note: 'bad' })).toBe(false);
    expect(errors(ClientFrame, { v: 1, type: 'listen.timer.add', id: '1', delayMs: 0, note: 'now' })).toEqual([]);

    // Client pause/resume frames
    expect(errors(ListenTimerPauseRequest, { timerId: 'lt_1' })).toEqual([]);
    expect(errors(ListenTimerResumeRequest, { timerId: 'lt_1' })).toEqual([]);
    expect(errors(ClientFrame, { v: 1, type: 'listen.timer.pause', id: '2', timerId: 'lt_1' })).toEqual([]);
    expect(errors(ClientFrame, { v: 1, type: 'listen.timer.resume', id: '3', timerId: 'lt_1' })).toEqual([]);
    expect(check(ClientFrame, { v: 1, type: 'listen.timer.pause', id: '2', timerId: '' })).toBe(false);
    expect(check(ClientFrame, { v: 1, type: 'listen.timer.resume', id: '3', timerId: '' })).toBe(false);

    // Host frames and answers
    expect(errors(HostRequestFrame, { v: 1, type: 'timers.list', id: '10' })).toEqual([]);
    expect(errors(HostRequestFrame, { v: 1, type: 'timers.list', id: '11', sessionKey: 's:main', includeEnded: true })).toEqual([]);
    expect(errors(HostRequestFrame, { v: 1, type: 'timer.pause', id: '12', timerId: 'lt_1' })).toEqual([]);
    expect(errors(HostRequestFrame, { v: 1, type: 'timer.resume', id: '13', timerId: 'lt_1' })).toEqual([]);
    expect(errors(HostRequestFrame, { v: 1, type: 'timer.cancel', id: '14', timerId: 'lt_1' })).toEqual([]);
    expect(errors(HostRequestFrame, { v: 1, type: 'schedule.pause', id: '15', scheduleId: 'sc_1' })).toEqual([]);
    expect(errors(HostRequestFrame, { v: 1, type: 'schedule.resume', id: '16', scheduleId: 'sc_1' })).toEqual([]);
    expect(check(HostRequestFrame, { v: 1, type: 'timer.pause', id: '12', timerId: '' })).toBe(false);
    expect(check(HostRequestFrame, { v: 1, type: 'schedule.pause', id: '15', scheduleId: '' })).toBe(false);

    // ScheduleView additive pause fields + answers
    const sched = {
      id: 'sc_1',
      when: { everyMinutes: 15 },
      text: 'ping',
      action: 'turn',
      createdBy: 'owner',
      createdAt: 1000,
      nextAt: 2000,
      paused: true,
      pausedAt: 1500,
      pauseReason: 'owner',
    };
    expect(errors(ScheduleView, sched)).toEqual([]);
    expect(errors(TimersListAnswer, { timers: [pausedTimer], schedules: [sched] })).toEqual([]);
    expect(errors(TimerPauseResult, { timer: pausedTimer })).toEqual([]);
    expect(errors(TimerResumeResult, { timer: baseTimer })).toEqual([]);
    expect(errors(TimerCancelResult, { timer: { ...baseTimer, state: 'cancelled', cancelledAt: 1600 } })).toEqual([]);
    expect(errors(SchedulePauseResult, { schedule: sched })).toEqual([]);
    expect(errors(ScheduleResumeResult, { schedule: { ...sched, paused: false } })).toEqual([]);
  });
});

describe('waiting requests risk classification and additive schemas', () => {
  it('classifyRequestRisk fails closed across shell, execute, omitted-risk defaultDeny, permissions, writes+network, secret, file_change, and plain question #RQ-6', async () => {
    const { classifyRequestRisk } = await import('../src/index.js');

    // High-risk cases (fail-closed)
    expect(classifyRequestRisk({ kind: 'tool_approval', risk: { writes: true, elevated: true }, defaultDeny: true })).toBe('high'); // Claude Code Bash / rm -rf ~ / ACP execute
    expect(classifyRequestRisk({ kind: 'tool_approval', risk: { writes: true }, defaultDeny: false })).toBe('high'); // mutating tool_approval even without elevated
    expect(classifyRequestRisk({ kind: 'tool_approval', risk: {}, defaultDeny: true })).toBe('high'); // omitted-risk defaultDeny tool_approval (ACP/bridge)
    expect(classifyRequestRisk({ kind: 'tool_approval', defaultDeny: true })).toBe('high'); // undefined risk + defaultDeny
    expect(classifyRequestRisk({ kind: 'file_change', risk: {}, defaultDeny: true })).toBe('high'); // omitted-risk defaultDeny file_change
    expect(classifyRequestRisk({ kind: 'permissions', risk: {}, defaultDeny: false })).toBe('high'); // permissions always high
    expect(classifyRequestRisk({ kind: 'file_change', risk: { writes: true, network: true }, defaultDeny: false })).toBe('high'); // writes && network
    expect(classifyRequestRisk({ kind: 'tool_approval', risk: { network: true }, defaultDeny: true })).toBe('high'); // defaultDeny + network (MCP)
    expect(classifyRequestRisk({ kind: 'file_change', risk: { writes: true, elevated: true }, defaultDeny: false })).toBe('high'); // elevated file_change (blockedPath / grantRoot)
    expect(
      classifyRequestRisk({
        kind: 'question',
        risk: {},
        defaultDeny: false,
        questions: [{ secret: false }, { secret: true }],
      }),
    ).toBe('high'); // secret question

    // Medium-risk cases
    expect(classifyRequestRisk({ kind: 'file_change', risk: { writes: true }, defaultDeny: true })).toBe('medium'); // scoped workspace file_change
    expect(classifyRequestRisk({ kind: 'file_change', risk: { writes: true }, defaultDeny: false })).toBe('medium');
    expect(classifyRequestRisk({ kind: 'tool_approval', risk: { network: true }, defaultDeny: false })).toBe('medium'); // non-defaultDeny read/network fetch
    expect(classifyRequestRisk({ kind: 'elicitation', risk: {}, defaultDeny: true })).toBe('medium'); // external MCP elicitation

    // Low-risk cases
    expect(
      classifyRequestRisk({
        kind: 'question',
        risk: {},
        defaultDeny: false,
        questions: [{ secret: false }],
      }),
    ).toBe('low'); // plain question
    expect(classifyRequestRisk({ kind: 'question', risk: {} })).toBe('low');
    expect(classifyRequestRisk({ kind: 'tool_approval', risk: {}, defaultDeny: false })).toBe('low'); // explicitly low-risk read-only tool
  });

  it('validates additive Part A waiting-request schemas on OpenRequest, ParkedRequest, FeedDelivery, SessionEvent, and ClientFrame #RQ-7 #FD-2 #PR-1', async () => {
    const {
      ClientFrame,
      FeedDelivery,
      OpenRequest,
      ParkedRequest,
      RequestsListAnswer,
      SessionEvent,
      WaitNotice,
    } = await import('../src/index.js');

    expect(errors(ClientFrame, { v: 1, type: 'requests.list', id: 'r1', includeParked: true })).toEqual([]);
    expect(check(ClientFrame, { v: 1, type: 'requests.list', id: 'r1', includeParked: 'yes' })).toBe(false);

    const openReq = {
      sessionKey: 'main',
      requestId: 'req-1',
      kind: 'question',
      title: 'Pick target',
      turnId: 't1',
      openedAt: 1000,
      risk: {},
      questions: [{ id: '0', text: 'Env?', options: [{ label: 'dev' }, { label: 'prod' }], defaultAnswer: 'dev' }],
      allowedDecisions: ['answer', 'deny'],
      allowAlways: false,
      defaultDeny: false,
      resolverKind: 'human',
      answerable: true,
      riskLevel: 'low',
      waitState: 'reminded',
      reminderStage: 1,
      nextAction: 'default_assume',
      nextActionAt: 601_000,
      waitingSince: 1000,
      defaultAt: 601_000,
      declaredDefaults: { '0': 'dev' },
    };
    expect(errors(OpenRequest, openReq)).toEqual([]);

    const parkedReq = {
      sessionKey: 'main',
      turnId: 't1',
      requestId: 'req-0',
      kind: 'tool_approval',
      title: 'Run bash',
      openedAt: 1000,
      expiredAt: 86_401_000,
      resumeHint: 'Request expired; send a message to resume.',
      agent: 'assistant',
    };
    expect(errors(ParkedRequest, parkedReq)).toEqual([]);
    expect(errors(RequestsListAnswer, { requests: [openReq], parked: [parkedReq] })).toEqual([]);

    const delivery = {
      id: 'd1',
      itemKey: 'req:main/t1/req-1:rem:1',
      kind: 'request',
      category: 'question',
      sessionKey: 'main',
      requestId: 'req-1',
      ruleId: 'owner-dm',
      target: 'fake:default:c1',
      channel: 'fake',
      account: 'default',
      conversationId: 'c1',
      status: 'sent',
      sentAt: 1000,
      stage: 'reminder',
      reminderIndex: 1,
      waitState: 'reminded',
      nextAction: 'expire_park',
      nextActionAt: 86_401_000,
      answeredBy: { kind: 'default', where: 'timeout' },
    };
    expect(errors(FeedDelivery, delivery)).toEqual([]);

    const baseEv = {
      v: 1,
      sessionKey: 'main',
      seq: 10,
      harness: 'fake',
      generation: 1,
      visibility: 'participants',
      ts: 5000,
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
    };
    expect(
      errors(SessionEvent, {
        ...baseEv,
        body: {
          t: 'request.opened',
          requestId: 'req-1',
          kind: 'question',
          title: 'Env?',
          risk: {},
          questions: [{ id: '0', text: 'Env?', defaultAnswer: 'dev' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
          defaultAfterMs: 60_000,
        },
      }),
    ).toEqual([]);
    expect(
      errors(SessionEvent, {
        ...baseEv,
        body: {
          t: 'request.resolved',
          requestId: 'req-1',
          decision: { kind: 'answer', answers: { '0': 'dev' } },
          by: { kind: 'default', where: 'timeout' },
          reason: 'default_assumed',
        },
      }),
    ).toEqual([]);
    expect(
      errors(SessionEvent, {
        ...baseEv,
        audience: 'status',
        body: { t: 'notice', code: 'request_expired_parked', message: 'Parked' },
      }),
    ).toEqual([]);
    expect(
      errors(SessionEvent, {
        ...baseEv,
        audience: 'status',
        body: { t: 'notice', code: 'request_default_assumed', message: 'Assumed default' },
      }),
    ).toEqual([]);

    expect(
      errors(WaitNotice, {
        seq: 1,
        at: 5000,
        wait: null,
        source: 'notice',
        eventId: 'request_parked:main:t1:req-1',
        event: 'notice',
        child: 'main',
        final: false,
        read: false,
        block: {
          event: 'notice',
          code: 'request.expired_parked',
          text: 'Parked',
          requestKind: 'tool_approval',
        },
      }),
    ).toEqual([]);
  });

  it('Part B appointed-agent protocol schemas validate cleanly and keep delegationChain off ClientInput and prefaceContext #RQ-8 #RQ-6 #PR-1', async () => {
    const {
      AgentResolver,
      AppointedDecision,
      AppointedDecisionsListAnswer,
      AppointedDecisionsListQuery,
      AppointedReplyArgs,
      AppointedReplyResult,
      Appointment,
      AppointmentDraft,
      AppointmentsListAnswer,
      CLIENT_FRAME_TYPES,
      ClientFrame,
      ClientInput,
      InputRecord,
      OpenRequest,
      OverturnStatus,
      PROTOCOL_VERSION,
      RequestOverturnArgs,
      RequestOverturnResult,
      ResolvedBy,
      Resolver,
      SessionEvent,
      prefaceContext,
      riskRank,
    } = await import('../src/index.js');

    expect(riskRank('low')).toBeLessThan(riskRank('medium'));
    expect(riskRank('medium')).toBeLessThan(riskRank('high'));

    const agentResolver = {
      kind: 'agent' as const,
      sessionKey: 's:reviewer:abc',
      appointedBy: 'owner:alice',
      appointmentId: 'app-1',
      timeoutMs: 120_000,
      kinds: ['question', 'file_change'] as const,
      maxRisk: 'medium' as const,
      chain: ['s:worker:1'],
      escalate: { kind: 'human' as const, principals: ['owner:alice'], routes: [] },
    };
    expect(errors(AgentResolver, agentResolver)).toEqual([]);
    expect(errors(Resolver, agentResolver)).toEqual([]);
    // High maxRisk and out-of-range timeoutMs rejected.
    expect(errors(AgentResolver, { ...agentResolver, maxRisk: 'high' }).length).toBeGreaterThan(0);
    expect(errors(AgentResolver, { ...agentResolver, timeoutMs: 1_000 }).length).toBeGreaterThan(0);
    expect(errors(AgentResolver, { ...agentResolver, timeoutMs: 1_000_000 }).length).toBeGreaterThan(0);

    expect(
      errors(ResolvedBy, {
        kind: 'agent',
        id: 'agent:reviewer',
        where: 'appointed:s:reviewer:abc',
        appointedBy: 'owner:alice',
        appointmentId: 'app-1',
      }),
    ).toEqual([]);

    expect(
      errors(OpenRequest, {
        sessionKey: 's:worker:1',
        requestId: 'r1',
        kind: 'question',
        title: 'Pick target',
        openedAt: 1000,
        risk: {},
        allowedDecisions: ['answer', 'deny'],
        allowAlways: false,
        defaultDeny: false,
        resolverKind: 'agent',
        answerable: true,
        riskLevel: 'low',
        waitState: 'pending_agent',
        nextAction: 'agent_timeout',
        nextActionAt: 121_000,
        appointed: {
          sessionKey: 's:reviewer:abc',
          agent: 'reviewer',
          appointmentId: 'app-1',
          appointedBy: 'owner:alice',
          deadlineAt: 121_000,
        },
      }),
    ).toEqual([]);

    const appDraft = {
      id: 'app-1',
      delegate: { sessionKey: 's:reviewer:abc' },
      scope: { agents: ['worker'], kinds: ['question', 'file_change'] as const, maxRisk: 'medium' as const },
      timeoutMs: 120_000,
      ttlMs: 3_600_000,
    };
    expect(errors(AppointmentDraft, appDraft)).toEqual([]);
    // permissions forbidden in appointment kinds; high forbidden in maxRisk.
    expect(errors(AppointmentDraft, { ...appDraft, scope: { ...appDraft.scope, kinds: ['permissions'] } }).length).toBeGreaterThan(0);
    expect(errors(AppointmentDraft, { ...appDraft, scope: { ...appDraft.scope, maxRisk: 'high' } }).length).toBeGreaterThan(0);

    const appointment = {
      id: 'app-1',
      source: 'runtime' as const,
      appointedBy: 'owner:alice',
      delegate: { sessionKey: 's:reviewer:abc' },
      scope: { agents: ['worker'], kinds: ['question', 'file_change'] as const, maxRisk: 'medium' as const },
      timeoutMs: 120_000,
      enabled: true,
      createdAt: 1000,
    };
    expect(errors(Appointment, appointment)).toEqual([]);
    expect(errors(AppointmentsListAnswer, { appointments: [appointment] })).toEqual([]);

    const decisionRow = {
      id: 'dec-1',
      sessionKey: 's:worker:1',
      turnKey: 't1',
      turnId: 't1',
      requestId: 'r1',
      requestKind: 'question' as const,
      requestTitle: 'Pick target',
      riskLevel: 'low' as const,
      appointmentId: 'app-1',
      appointedBy: 'owner:alice',
      delegateSessionKey: 's:reviewer:abc',
      delegateAgent: 'reviewer',
      decision: { kind: 'answer' as const, answers: { q0: 'staging' } },
      note: 'Safe default for staging',
      decidedAt: 2000,
      overturnStatus: 'overturned' as const,
    };
    expect(errors(OverturnStatus, 'post_hoc_correction_only')).toEqual([]);
    expect(errors(AppointedDecision, decisionRow)).toEqual([]);
    expect(errors(AppointedDecisionsListQuery, { sessionKey: 's:worker:1', limit: 20 })).toEqual([]);
    expect(errors(AppointedDecisionsListAnswer, { decisions: [decisionRow] })).toEqual([]);
    expect(errors(RequestOverturnArgs, { sessionKey: 's:worker:1', requestId: 'r1', note: 'Use prod', interrupt: true, revokeAppointment: true })).toEqual([]);
    expect(
      errors(RequestOverturnResult, {
        sessionKey: 's:worker:1',
        requestId: 'r1',
        turnKey: 't1',
        overturnStatus: 'overturned_interrupted',
        interrupted: true,
        appointmentRevoked: true,
        decision: decisionRow,
      }),
    ).toEqual([]);
    expect(
      errors(AppointedReplyArgs, {
        reviewToken: 'rv_0123456789abcdef',
        action: 'answer',
        decision: { kind: 'allow_once' },
        note: 'Looks safe',
      }),
    ).toEqual([]);
    expect(
      errors(AppointedReplyResult, {
        ok: true,
        action: 'answer',
        sessionKey: 's:worker:1',
        requestId: 'r1',
        settled: true,
      }),
    ).toEqual([]);

    // InputRecord.delegationChain is supported, never on ClientInput, and never rendered in prefaceContext.
    expect('delegationChain' in ClientInput.properties).toBe(false);
    const rec = {
      inputId: 'appoint:abc',
      origin: { kind: 'system' as const, principal: null, evidence: 'daemon' as const, via: 'local:default:s', adapter: 'local' },
      content: [{ type: 'text' as const, text: 'review' }],
      replyRoute: null,
      delegationChain: ['s:worker:1'],
      channelContext: { channel: 'local' },
    };
    expect(errors(InputRecord, rec)).toEqual([]);
    expect(prefaceContext(rec)).toEqual([]);

    // New notice codes and ClientFrame types.
    const baseEv = {
      v: PROTOCOL_VERSION,
      sessionKey: 's:worker:1',
      seq: 1,
      harness: 'fake',
      generation: 1,
      visibility: 'participants' as const,
      ts: 1000,
      level: 'primary' as const,
      audience: 'status' as const,
      durability: 'durable' as const,
    };
    expect(errors(SessionEvent, { ...baseEv, body: { t: 'notice', code: 'request_appointed_escalated', message: 'escalated' } })).toEqual([]);
    expect(errors(SessionEvent, { ...baseEv, body: { t: 'notice', code: 'request_overturned', message: 'overturned' } })).toEqual([]);

    for (const t of ['appointments.list', 'appointments.add', 'appointments.remove', 'requests.appointed.list', 'requests.overturn', 'request.appointed.reply']) {
      expect(CLIENT_FRAME_TYPES).toContain(t);
    }
    expect(errors(ClientFrame, { v: PROTOCOL_VERSION, type: 'appointments.list', id: 'f1', includeAll: true })).toEqual([]);
    expect(errors(ClientFrame, { v: PROTOCOL_VERSION, type: 'appointments.add', id: 'f2', appointment: appDraft })).toEqual([]);
    expect(errors(ClientFrame, { v: PROTOCOL_VERSION, type: 'appointments.remove', id: 'f3', appointmentId: 'app-1' })).toEqual([]);
    expect(errors(ClientFrame, { v: PROTOCOL_VERSION, type: 'requests.appointed.list', id: 'f4', sessionKey: 's:worker:1' })).toEqual([]);
    expect(errors(ClientFrame, { v: PROTOCOL_VERSION, type: 'requests.overturn', id: 'f5', sessionKey: 's:worker:1', requestId: 'r1' })).toEqual([]);
    expect(
      errors(ClientFrame, {
        v: PROTOCOL_VERSION,
        type: 'request.appointed.reply',
        id: 'f6',
        reviewToken: 'rv_abc',
        action: 'pass_up',
        note: 'Unclear impact',
      }),
    ).toEqual([]);
  });

  it('validates IO Rules schemas, duration helpers, additive request fields, resolve passOn variant, and rules.* frames #PR-1 #RQ-6 #RQ-7', async () => {
    const {
      AgentResolver,
      AppointedDecision,
      CLIENT_FRAME_TYPES,
      ClientCommand,
      ClientFrame,
      HOST_REQUEST_FRAME_TYPES,
      IoRule,
      IoRuleDraft,
      IoRuleExecutionPlan,
      IoRuleTestResult,
      IoRuleTestSample,
      OpenRequest,
      PROTOCOL_VERSION,
      RequestOverturnArgs,
      ResolvedBy,
      RuleDuration,
      RulesAddArgs,
      RulesAddResult,
      RulesListArgs,
      RulesListResult,
      RulesRemoveArgs,
      RulesRemoveResult,
      RulesTestArgs,
      RulesTestResult,
      STORED_RULE_ID_PATTERN,
      USER_RULE_ID_PATTERN,
      formatRuleDuration,
      parseRuleDuration,
    } = await import('../src/index.js');

    // Duration parsing and formatting
    expect(parseRuleDuration(0)).toBe(0);
    expect(parseRuleDuration(500)).toBe(500);
    expect(parseRuleDuration('0s')).toBe(0);
    expect(parseRuleDuration('30s')).toBe(30_000);
    expect(parseRuleDuration('10m')).toBe(600_000);
    expect(parseRuleDuration('2h')).toBe(7_200_000);
    expect(parseRuleDuration('7d')).toBe(604_800_000);
    expect(parseRuleDuration('250ms')).toBe(250);
    // Rejects invalid, negative, float, NaN, overflow
    expect(parseRuleDuration(-1)).toBeUndefined();
    expect(parseRuleDuration(1.5)).toBeUndefined();
    expect(parseRuleDuration(Number.NaN)).toBeUndefined();
    expect(parseRuleDuration(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(parseRuleDuration(Number.MAX_SAFE_INTEGER + 1)).toBeUndefined();
    expect(parseRuleDuration('-5s')).toBeUndefined();
    expect(parseRuleDuration('5w')).toBeUndefined();
    expect(parseRuleDuration('10')).toBeUndefined();
    expect(parseRuleDuration('99999999999999999999d')).toBeUndefined();
    expect(parseRuleDuration('9007199254740992ms')).toBeUndefined();

    expect(formatRuleDuration(0)).toBe('0s');
    expect(formatRuleDuration(250)).toBe('250ms');
    expect(formatRuleDuration(30_000)).toBe('30s');
    expect(formatRuleDuration(600_000)).toBe('10m');
    expect(formatRuleDuration(7_200_000)).toBe('2h');
    expect(formatRuleDuration(604_800_000)).toBe('7d');
    expect(() => formatRuleDuration(-1)).toThrow(RangeError);
    expect(() => formatRuleDuration(1.5)).toThrow(RangeError);

    expect(errors(RuleDuration, '30s')).toEqual([]);
    expect(errors(RuleDuration, 0)).toEqual([]);
    expect(check(RuleDuration, -1)).toBe(false);
    expect(check(RuleDuration, '10x')).toBe(false);

    // ID pattern separation
    const userRe = new RegExp(USER_RULE_ID_PATTERN);
    const storedRe = new RegExp(STORED_RULE_ID_PATTERN);
    expect(userRe.test('owner-requests')).toBe(true);
    expect(userRe.test('default:request-lifecycle')).toBe(false);
    expect(userRe.test('legacy:policy:requests')).toBe(false);
    expect(storedRe.test('owner-requests')).toBe(true);
    expect(storedRe.test('default:request-lifecycle')).toBe(true);
    expect(storedRe.test('legacy:host-binding:abc-123:requests')).toBe(true);
    expect(storedRe.test('other:foo')).toBe(false);

    // Rule draft & stored rule schemas
    const draft = {
      id: 'owner-requests',
      label: 'Inbox first then chat channel',
      on: ['request' as const],
      when: { agents: ['worker-agent'], bindings: ['b1'], maxRisk: 'low' as const },
      steps: [
        { after: '0s', target: { kind: 'inbox' as const }, standing: 'answer' as const },
        { after: '30s', target: { kind: 'channel' as const, channel: 'chat-channel' }, standing: 'answer' as const },
        { after: '24h', target: { kind: 'expire' as const } },
      ],
    };
    expect(errors(IoRuleDraft, draft)).toEqual([]);
    expect(check(IoRuleDraft, { ...draft, id: 'default:bad' })).toBe(false);
    expect(check(IoRuleDraft, { ...draft, extra: true })).toBe(false);

    const storedRule = {
      ...draft,
      id: 'legacy:feed:r0',
      enabled: true,
      priority: 0,
      source: 'legacy' as const,
      createdBy: 'owner:alice',
      createdAt: 1000,
    };
    expect(errors(IoRule, storedRule)).toEqual([]);

    // Dry-run sample & result schemas
    const sample = {
      event: 'request' as const,
      sessionKey: 'worker-agent:main',
      agent: 'worker-agent',
      bindingId: 'b1',
      requestKind: 'tool_approval' as const,
      riskLevel: 'low' as const,
      isOwner: true,
    };
    expect(errors(IoRuleTestSample, sample)).toEqual([]);
    const plan = {
      ownerEligible: true,
      inbox: true,
      agentAnswerSteps: [],
      agentObserveSteps: [],
      channelSteps: [
        {
          ruleId: 'owner-requests',
          ruleSource: 'config' as const,
          stepIndex: 1,
          stepKey: 'step:owner-requests:1',
          afterMs: 30_000,
          target: { kind: 'channel' as const, channel: 'chat-channel' },
          standing: 'answer' as const,
        },
      ],
      steps: [],
      skipped: [],
      allowsHeadlessUpgrade: true,
    };
    expect(errors(IoRuleExecutionPlan, plan)).toEqual([]);
    const testResult = {
      matched: [{ ruleId: 'owner-requests', source: 'config' as const, priority: 0, specificity: 1500 }],
      plan,
      notes: [],
    };
    expect(errors(IoRuleTestResult, testResult)).toEqual([]);
    expect(errors(RulesListArgs, { includeAll: true })).toEqual([]);
    expect(errors(RulesListResult, { rules: [storedRule] })).toEqual([]);
    expect(errors(RulesAddArgs, { rule: draft })).toEqual([]);
    expect(errors(RulesAddResult, { rule: storedRule })).toEqual([]);
    expect(errors(RulesRemoveArgs, { ruleId: 'legacy:feed:r0' })).toEqual([]);
    expect(errors(RulesRemoveResult, { removed: true, rule: storedRule })).toEqual([]);
    expect(errors(RulesTestArgs, { sample })).toEqual([]);
    expect(errors(RulesTestResult, testResult)).toEqual([]);

    // Additive fields on existing request schemas
    expect(
      errors(AgentResolver, {
        kind: 'agent',
        sessionKey: 'helper:main',
        appointedBy: 'owner:alice',
        appointmentId: 'helper-low-risk',
        ruleId: 'helper-low-risk',
        stepIndex: 0,
        timeoutMs: 120_000,
        kinds: ['tool_approval'],
        maxRisk: 'low',
      }),
    ).toEqual([]);
    expect(
      errors(ResolvedBy, {
        kind: 'agent',
        id: 'session:helper:main',
        where: 'rule:helper-low-risk',
        appointedBy: 'owner:alice',
        appointmentId: 'helper-low-risk',
        ruleId: 'helper-low-risk',
      }),
    ).toEqual([]);
    expect(
      errors(OpenRequest, {
        sessionKey: 'worker:1',
        requestId: 'r1',
        kind: 'tool_approval',
        title: 'Run tests',
        openedAt: 1000,
        risk: {},
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
        answerable: true,
        activeRule: { ruleId: 'owner-requests', stepIndex: 1, label: 'Inbox first' },
      }),
    ).toEqual([]);
    expect(
      errors(AppointedDecision, {
        id: 'dec-1',
        sessionKey: 'worker:1',
        turnKey: 't1',
        requestId: 'r1',
        requestKind: 'tool_approval',
        requestTitle: 'Run tests',
        riskLevel: 'low',
        appointmentId: 'helper-low-risk',
        ruleId: 'helper-low-risk',
        appointedBy: 'owner:alice',
        delegateSessionKey: 'helper:main',
        decision: { kind: 'allow_once' },
        decidedAt: 2000,
      }),
    ).toEqual([]);
    expect(errors(RequestOverturnArgs, { sessionKey: 'worker:1', requestId: 'r1', revokeRule: true })).toEqual([]);

    // Discriminated resolve variants on ClientCommand
    expect(
      errors(ClientCommand, {
        type: 'resolve',
        sessionKey: 'worker:1',
        requestId: 'r1',
        decision: { kind: 'allow_once' },
        note: 'safe read',
        // Open Variant 1 keeps full Command with `origin` valid
        origin: { kind: 'human', principal: { id: 'owner:alice', labels: ['owner'] }, evidence: 'daemon', via: 'local' },
      }),
    ).toEqual([]);
    expect(
      errors(ClientCommand, {
        type: 'resolve',
        sessionKey: 'worker:1',
        requestId: 'r1',
        passOn: true,
        note: 'ambiguous path',
      }),
    ).toEqual([]);
    // Variant 2 rejects extra keys (`decision`, `onBehalfOf`) and non-true `passOn`
    expect(
      check(ClientCommand, {
        type: 'resolve',
        sessionKey: 'worker:1',
        requestId: 'r1',
        passOn: true,
        onBehalfOf: 'owner:alice',
      }),
    ).toBe(false);
    expect(
      check(ClientCommand, {
        type: 'resolve',
        sessionKey: 'worker:1',
        requestId: 'r1',
        passOn: false,
      }),
    ).toBe(false);

    // ClientFrame `rules.*` frames & disjointness from HOST_REQUEST_FRAME_TYPES
    const hostSet = new Set<string>(HOST_REQUEST_FRAME_TYPES);
    for (const t of ['rules.list', 'rules.add', 'rules.remove', 'rules.test']) {
      expect(CLIENT_FRAME_TYPES).toContain(t);
      expect(hostSet.has(t)).toBe(false);
    }
    expect(errors(ClientFrame, { v: PROTOCOL_VERSION, type: 'rules.list', id: 'r1', includeAll: true })).toEqual([]);
    expect(errors(ClientFrame, { v: PROTOCOL_VERSION, type: 'rules.add', id: 'r2', rule: draft })).toEqual([]);
    expect(errors(ClientFrame, { v: PROTOCOL_VERSION, type: 'rules.remove', id: 'r3', ruleId: 'owner-requests' })).toEqual([]);
    expect(errors(ClientFrame, { v: PROTOCOL_VERSION, type: 'rules.test', id: 'r4', sample })).toEqual([]);
    expect(check(ClientFrame, { v: PROTOCOL_VERSION, type: 'rules.remove', id: 'r5', ruleId: 'bad id' })).toBe(false);
  });

  it('Part 1 process-proof ExecRpc.as, agent.rpc.as feature, challenge/prove frames, and pure reachSocketPathFor validate cleanly #RF-18', async () => {
    const {
      EXEC_HOST_FEATURES,
      ExecRpc,
      SessionChallengeResult,
      SessionProveRequest,
      hasValidExecRpcAuth,
      parseExecRpc,
      reachSocketPathFor,
    } = await import('../src/index.js');

    expect(EXEC_HOST_FEATURES.agentRpcAs).toBe('agent.rpc.as');
    expect(errors(ExecRpc, { t: 'rpc', id: '1', as: { ref: 'obs_1', nativeId: 'nat_1' }, op: 'caller.whoami', body: {} })).toEqual([]);
    expect(hasValidExecRpcAuth({ token: 'aios_h_aaaaaaaaaaaaaaaa_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' })).toBe(true);
    expect(hasValidExecRpcAuth({ as: { ref: 'obs_1', nativeId: 'nat_1' } })).toBe(true);
    expect(hasValidExecRpcAuth({})).toBe(false);
    expect(
      hasValidExecRpcAuth({
        token: 'aios_h_aaaaaaaaaaaaaaaa_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        as: { ref: 'obs_1', nativeId: 'nat_1' },
      }),
    ).toBe(false);

    expect(parseExecRpc({ t: 'rpc', id: '1', as: { ref: 'obs_1', nativeId: 'nat_1' }, op: 'caller.whoami', body: {} }).ok).toBe(true);
    expect(parseExecRpc({ t: 'rpc', id: '1', op: 'caller.whoami', body: {} }).ok).toBe(false);
    expect(
      parseExecRpc({
        t: 'rpc',
        id: '1',
        token: 'aios_h_aaaaaaaaaaaaaaaa_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        as: { ref: 'obs_1', nativeId: 'nat_1' },
        op: 'caller.whoami',
        body: {},
      }).ok,
    ).toBe(false);

    expect(errors(SessionChallengeResult, { nonce: `aioc_${'a'.repeat(32)}`, ttlMs: 10_000 })).toEqual([]);
    expect(errors(SessionProveRequest, { nonce: `aioc_${'b'.repeat(32)}`, pid: 42 })).toEqual([]);
    expect(check(SessionProveRequest, { nonce: 'bad', pid: 42 })).toBe(false);
    expect(check(SessionProveRequest, { nonce: `aioc_${'b'.repeat(32)}`, pid: 0 })).toBe(false);

    const { CallerWhoamiAnswer } = await import('../src/index.js');
    expect(
      errors(CallerWhoamiAnswer, {
        session: 'observe:m_1/nat1',
        agent: 'observe',
        machine: 'box-a',
        scope: 'session',
        isolated: false,
        via: 'process',
        harness: 'codex',
      }),
    ).toEqual([]);
    expect(
      errors(CallerWhoamiAnswer, {
        session: null,
        agent: null,
        machine: 'local',
        scope: 'owner',
        isolated: false,
        via: 'local',
      }),
    ).toEqual([]);
    expect(
      check(CallerWhoamiAnswer, {
        session: null,
        agent: null,
        machine: 'local',
        scope: 'owner',
        isolated: false,
        via: 'bogus',
      }),
    ).toBe(false);

    const shortPath = reachSocketPathFor('/tmp/aio-short');
    expect(shortPath.endsWith('/reach.sock')).toBe(true);
    expect(Buffer.byteLength(shortPath, 'utf8')).toBeLessThanOrEqual(99);

    const longPath = reachSocketPathFor(`/tmp/${'segment/'.repeat(20)}state`);
    expect(Buffer.byteLength(longPath, 'utf8')).toBeLessThanOrEqual(99);
    expect(longPath).toBe(reachSocketPathFor(`/tmp/${'segment/'.repeat(20)}state`));
  });

  it('Part 5 agents.list frame, PlacementMachine.machineId, AgentReachEntry/AgentsListAnswer schemas, and formatAgentsListLines #RF-21', async () => {
    const {
      AGENTS_LIST_LIMIT,
      AgentReachCapability,
      AgentReachEntry,
      AgentsListAnswer,
      CLIENT_FRAME_TYPES,
      ClientFrame,
      HOST_REQUEST_FRAME_TYPES,
      PlacementMachine,
      PROTOCOL_VERSION,
      formatAgentsListLines,
    } = await import('../src/index.js');

    expect(AGENTS_LIST_LIMIT).toBe(200);
    expect(CLIENT_FRAME_TYPES).toContain('agents.list');
    expect(HOST_REQUEST_FRAME_TYPES).not.toContain('agents.list');
    expect(errors(ClientFrame, { v: PROTOCOL_VERSION, type: 'agents.list', id: 'ag_1' })).toEqual([]);
    expect(
      errors(PlacementMachine, {
        name: 'box-a',
        machineId: 'm_aaaaaaaaaaaaaaaaaaaa',
        self: false,
        state: 'ready',
        kinds: ['claude-code'],
      }),
    ).toEqual([]);

    expect(errors(AgentReachCapability, 'tell')).toEqual([]);
    expect(errors(AgentReachCapability, 'ask')).toEqual([]);
    expect(check(AgentReachCapability, 'run')).toBe(false);

    const selfEntry = {
      session: 'observe:m_aaaaaaaaaaaaaaaaaaaa/nat1',
      machine: 'box-a',
      harness: 'claude-code',
      cwd: '~/repo',
      state: 'idle',
      listening: ['tell', 'ask'],
      can: [],
      you: true as const,
    };
    const peerEntry = {
      session: 's:coder:abc',
      machine: 'local',
      state: 'running',
      listening: [],
      can: ['tell', 'ask'],
    };
    expect(errors(AgentReachEntry, selfEntry)).toEqual([]);
    expect(errors(AgentReachEntry, peerEntry)).toEqual([]);
    expect(check(AgentReachEntry, { ...peerEntry, you: false })).toBe(false);
    expect(errors(AgentsListAnswer, { agents: [selfEntry, peerEntry], truncated: true })).toEqual([]);

    const lines = formatAgentsListLines({ agents: [selfEntry, peerEntry] });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('observe:m_aaaaaaaaaaaaaaaaaaaa/nat1');
    expect(lines[0]).toContain('listen=tell,ask');
    expect(lines[0]).toContain('can=-');
    expect(lines[0]).toMatch(/\tyou$/);
    expect(lines[1]).toContain('s:coder:abc');
    expect(lines[1]).toContain('can=tell,ask');
    expect(lines[1]).not.toMatch(/\tyou$/);
  });

  it('validates canonicalHarnessKind, authoritativeConversationId, and additive join fields on Placement, PlacementObserved, and ExecObserved #PL-1 #OV-9', async () => {
    const {
      ExecObserved,
      Placement,
      PlacementObserved,
      authoritativeConversationId,
      canonicalHarnessKind,
    } = await import('../src/index.js');

    const aliases = { claude: 'claude-code', antigravity: 'agy', 'antigravity-cli': 'agy' };
    expect(canonicalHarnessKind('claude', aliases)).toBe('claude-code');
    expect(canonicalHarnessKind('Claude-Code')).toBe('claude-code');
    expect(canonicalHarnessKind('claude_code')).toBe('claude-code');
    expect(canonicalHarnessKind('antigravity', aliases)).toBe('agy');
    expect(canonicalHarnessKind('antigravity-cli', aliases)).toBe('agy');
    expect(canonicalHarnessKind('AGY')).toBe('agy');
    expect(canonicalHarnessKind('codex')).toBe('codex');
    expect(canonicalHarnessKind('acp')).toBe('acp');
    expect(canonicalHarnessKind('')).toBeUndefined();
    expect(canonicalHarnessKind('   ')).toBeUndefined();
    expect(canonicalHarnessKind('x'.repeat(65))).toBeUndefined();
    expect(canonicalHarnessKind('toString', aliases)).toBe('tostring');
    expect(canonicalHarnessKind('__proto__', aliases)).toBe('--proto--');
    expect(canonicalHarnessKind('constructor', aliases)).toBe('constructor');
    expect(canonicalHarnessKind('claude', { claude: '  Claude_Code  ' })).toBe('claude-code');
    expect(canonicalHarnessKind(undefined)).toBeUndefined();

    expect(authoritativeConversationId('m_aaaaaaaaaaaaaaaaaaaa/conv-1', 'm_aaaaaaaaaaaaaaaaaaaa')).toBe('conv-1');
    expect(authoritativeConversationId('m_bbbbbbbbbbbbbbbbbbbb/conv-2')).toBe('conv-2');
    expect(authoritativeConversationId('m_bbbbbbbbbbbbbbbbbbbb/  conv-2  ')).toBe('conv-2');
    expect(authoritativeConversationId('m_bbbbbbbbbbbbbbbbbbbb/')).toBeUndefined();
    expect(authoritativeConversationId('m_bbbbbbbbbbbbbbbbbbbb/   ')).toBeUndefined();
    expect(authoritativeConversationId('m_bbbbbbbbbbbbbbbbbbbb/   pending:abc')).toBeUndefined();
    expect(authoritativeConversationId('/conv-1', '')).toBe('/conv-1');
    expect(authoritativeConversationId('pending:abc')).toBeUndefined();
    expect(authoritativeConversationId('x'.repeat(257))).toBeUndefined();
    expect(authoritativeConversationId('   ')).toBeUndefined();
    expect(authoritativeConversationId('conv-3')).toBe('conv-3');

    const basePlacement = { machine: 'local', self: true, observed: false };
    expect(errors(Placement, basePlacement)).toEqual([]);
    expect(errors(Placement, { ...basePlacement, harnessKind: 'claude-code', conversationId: 'conv-1' })).toEqual([]);
    expect(check(Placement, { ...basePlacement, harnessKind: '' })).toBe(false);
    expect(check(Placement, { ...basePlacement, conversationId: '' })).toBe(false);

    const baseObs = {
      ref: 'd_1',
      kind: 'agy',
      startedAt: 1,
      where: { mux: 'herdr', server: 'default', pane: 'w1:p1' },
      state: 'idle',
      bound: true,
    };
    expect(errors(PlacementObserved, baseObs)).toEqual([]);
    expect(errors(PlacementObserved, { ...baseObs, harnessKind: 'agy', conversationId: 'conv-1' })).toEqual([]);
    expect(check(PlacementObserved, { ...baseObs, harnessKind: '' })).toBe(false);

    const baseExecObs = {
      ref: 'd_1',
      harness: 'observe-agy',
      kind: 'agy',
      bound: true,
      live: true,
      startedAt: 1,
      where: { mux: 'herdr', server: 'default', pane: 'w1:p1' },
      state: 'idle',
      input: 'pane',
    };
    expect(errors(ExecObserved, baseExecObs)).toEqual([]);
    expect(errors(ExecObserved, { ...baseExecObs, harnessKind: 'agy', conversationId: 'conv-1' })).toEqual([]);
    expect(check(ExecObserved, { ...baseExecObs, conversationId: '' })).toBe(false);
  });
});
