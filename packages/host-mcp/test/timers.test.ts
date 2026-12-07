import { afterEach, describe, expect, it } from 'vitest';
import type { ListenTimer, TurnContext } from '@agents-io/protocol';
import { Hub, MemorySessionLog, Outbox, defaultPolicy } from '@agents-io/session';
import {
  HostMcpServer,
  HostTools,
  MemoryBlobStore,
  TOOL_GROUP_DEFS,
  timerToolHandlers,
  type SessionTimers,
} from '../src/index.js';

const servers: HostMcpServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

const turnFor = (sessionKey: string): TurnContext => ({
  sessionKey,
  turnId: 't1',
  run: { profile: 'bypass', mode: 'default' },
  inputs: [],
  replyRoute: { channel: 'local', account: 'default', conversationId: sessionKey },
  deliveries: [],
});

function makeMemoryTimers(opts: { max?: number; streak?: number } = {}) {
  const store = new Map<string, ListenTimer>();
  let seq = 0;
  let streakCount = opts.streak ?? 0;
  const maxStreak = opts.max ?? 5;
  const calls: Array<{ op: string; sessionKey: string; arg: unknown }> = [];

  const backend: SessionTimers = {
    add: async (sessionKey, draft) => {
      calls.push({ op: 'add', sessionKey, arg: draft });
      if (draft.note === '__self_wake_limit__') {
        throw Object.assign(new Error('consecutive self-wake limit reached (5/5); wait for a person or outside event'), { code: 'self_wake_limit' });
      }
      if (draft.note === '__limit__') {
        throw Object.assign(new Error('timer limit reached (16/16)'), { code: 'limit' });
      }
      if (draft.delayMs !== undefined && draft.delayMs < 60_000) {
        throw Object.assign(new Error(`timer delay must be at least 60s (got ${Math.round(draft.delayMs / 1000)}s)`), { code: 'bad_request' });
      }
      const id = `lt_${++seq}`;
      const now = Date.now();
      const timer: ListenTimer = {
        id,
        target: sessionKey,
        fireAt: draft.fireAt ?? now + (draft.delayMs ?? 0),
        note: draft.note,
        state: 'armed',
        createdAt: now,
        madeBy: `session:${sessionKey}`,
        ...(draft.clientId ? { clientId: draft.clientId } : {}),
      };
      store.set(id, timer);
      return timer;
    },
    list: (sessionKey, o) => {
      calls.push({ op: 'list', sessionKey, arg: o });
      const timers = [...store.values()].filter((t) => t.target === sessionKey && (o?.includeEnded ? true : t.state === 'armed' || t.state === 'paused'));
      return { timers, streak: { count: streakCount, max: maxStreak } };
    },
    cancel: async (sessionKey, timerId) => {
      calls.push({ op: 'cancel', sessionKey, arg: timerId });
      const cur = store.get(timerId);
      if (!cur) throw Object.assign(new Error(`unknown timer ${timerId}`), { code: 'not_found' });
      const next: ListenTimer = { ...cur, state: 'cancelled', cancelledAt: Date.now() };
      store.set(timerId, next);
      return next;
    },
  };

  return { backend, store, calls, setStreak: (n: number) => (streakCount = n) };
}

function makeTools(o: Partial<ConstructorParameters<typeof HostTools>[0]> = {}) {
  const hub = new Hub(new MemorySessionLog());
  return new HostTools({
    hub,
    outbox: new Outbox({ hub }),
    policy: defaultPolicy({ owners: ['local:me'] }),
    turn: (sk) => turnFor(sk),
    adapter: () => undefined,
    blobs: new MemoryBlobStore(),
    cwd: () => '/',
    ...o,
  });
}

describe('host-mcp timer tools (timer_set, timer_list, timer_cancel)', () => {
  it('supports duration strings (in), delay_ms, ISO/Unix at, clientId, list with streak, and cancel #CF-6', async () => {
    const { backend, calls, setStreak } = makeMemoryTimers();
    const tools = makeTools({ timers: backend });
    const b = { sessionKey: 's:alpha', generation: 1 };

    // Duration string `in` (90s, 10m, 2h, 1d)
    const r1 = JSON.parse(await tools.call(b, 'timer_set', { in: '90s', note: 'check build', id: 'build-1' }));
    expect(r1).toMatchObject({ id: 'lt_1', target: 's:alpha', state: 'armed', note: 'check build', clientId: 'build-1' });
    expect(r1.fireAtIso).toBe(new Date(r1.fireAt).toISOString());
    expect(calls.at(-1)).toEqual({ op: 'add', sessionKey: 's:alpha', arg: { delayMs: 90_000, note: 'check build', clientId: 'build-1' } });

    await tools.call(b, 'timer_set', { in: '10m', note: 'ten min' });
    expect(calls.at(-1)!.arg).toEqual({ delayMs: 600_000, note: 'ten min' });
    await tools.call(b, 'timer_set', { in: '2h', note: 'two hr' });
    expect(calls.at(-1)!.arg).toEqual({ delayMs: 7_200_000, note: 'two hr' });
    await tools.call(b, 'timer_set', { in: '1d', note: 'one day' });
    expect(calls.at(-1)!.arg).toEqual({ delayMs: 86_400_000, note: 'one day' });

    // delay_ms
    await tools.call(b, 'timer_set', { delay_ms: 120_000, note: 'ms delay' });
    expect(calls.at(-1)!.arg).toEqual({ delayMs: 120_000, note: 'ms delay' });

    // ISO timestamp `at`
    const iso = '2026-12-08T12:00:00.000Z';
    const rIso = JSON.parse(await tools.call(b, 'timer_set', { at: iso, note: 'iso time' }));
    expect(rIso.fireAt).toBe(Date.parse(iso));
    expect(rIso.fireAtIso).toBe(iso);

    // Unix ms `at`
    const ts = Date.parse('2026-12-08T13:00:00.000Z');
    const rUnix = JSON.parse(await tools.call(b, 'timer_set', { at: ts, note: 'unix time' }));
    expect(rUnix.fireAt).toBe(ts);

    // timer_list returns { timers, streak }
    setStreak(2);
    const listed = JSON.parse(await tools.call(b, 'timer_list', {}));
    expect(listed.timers).toHaveLength(7);
    expect(listed.streak).toEqual({ count: 2, max: 5 });

    // timer_cancel returns ListenTimer directly
    const cancelled = JSON.parse(await tools.call(b, 'timer_cancel', { id: 'lt_1' }));
    expect(cancelled).toMatchObject({ id: 'lt_1', state: 'cancelled' });

    // Active list hides cancelled; include_ended: true shows it
    const activeOnly = JSON.parse(await tools.call(b, 'timer_list', {}));
    expect(activeOnly.timers).toHaveLength(6);
    const withEnded = JSON.parse(await tools.call(b, 'timer_list', { include_ended: true }));
    expect(withEnded.timers).toHaveLength(7);
  });

  it('validates inputs (rejecting negative/garbage timestamps) and passes through backend errors cleanly without internal-error wrapping #CF-6 #RF-16', async () => {
    const { backend } = makeMemoryTimers();
    const tools = makeTools({ timers: backend });
    const b = { sessionKey: 's:alpha', generation: 1 };

    await expect(tools.call(b, 'timer_set', { note: 'missing time' })).rejects.toThrow(/give exactly one of in/);
    await expect(tools.call(b, 'timer_set', { in: '2m', delay_ms: 120_000, note: 'both' })).rejects.toThrow(/give exactly one of in/);
    await expect(tools.call(b, 'timer_set', { in: 'bogus', note: 'bad dur' })).rejects.toThrow(/invalid duration/);
    await expect(tools.call(b, 'timer_set', { in: '-60s', note: 'neg dur' })).rejects.toThrow(/invalid duration/);
    await expect(tools.call(b, 'timer_set', { at: 'not-a-date', note: 'bad iso' })).rejects.toThrow(/invalid timestamp/);
    await expect(tools.call(b, 'timer_set', { at: '-10', note: 'neg iso' })).rejects.toThrow(/invalid timestamp/);
    await expect(tools.call(b, 'timer_set', { at: '-5', note: 'neg iso 2' })).rejects.toThrow(/invalid timestamp/);
    await expect(tools.call(b, 'timer_set', { at: 'foo-1', note: 'garbage iso' })).rejects.toThrow(/invalid timestamp/);
    await expect(tools.call(b, 'timer_set', { at: 'a:1', note: 'colon iso' })).rejects.toThrow(/invalid timestamp/);
    await expect(tools.call(b, 'timer_set', { at: -100, note: 'neg unix' })).rejects.toThrow(/non-negative finite/);
    await expect(tools.call(b, 'timer_set', { in: '2m', note: '   ' })).rejects.toThrow(/note is required/);
    await expect(tools.call(b, 'timer_set', { in: '2m', note: 'hi', target: 's:other' })).rejects.toThrow(/has no target/);

    // Verify actionable error passthrough over real HostMcpServer HTTP RPC
    const srv = new HostMcpServer({ tools });
    servers.push(srv);
    const url = await srv.listen();
    const { token } = srv.mcpFor({ sessionKey: 's:alpha', generation: 1, harnessId: 'fake' });
    const rpcCall = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      return ((await res.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
    };

    const lim = await rpcCall('timer_set', { in: '2m', note: '__self_wake_limit__' });
    expect(lim.isError).toBe(true);
    expect(lim.content[0]!.text).toContain('consecutive self-wake limit reached');
    expect(lim.content[0]!.text).not.toContain('internal error');

    const cap = await rpcCall('timer_set', { in: '2m', note: '__limit__' });
    expect(cap.isError).toBe(true);
    expect(cap.content[0]!.text).toContain('timer limit reached');

    const short = await rpcCall('timer_set', { in: '30s', note: 'too fast' });
    expect(short.isError).toBe(true);
    expect(short.content[0]!.text).toContain('at least 60s');
  });

  it('reports abilities.timers in get_channel_context (direct control, module + kept, and null when absent) #CF-6', async () => {
    const b = { sessionKey: 's:alpha', generation: 1 };

    // 1. Direct control
    const { backend } = makeMemoryTimers();
    const direct = makeTools({ timers: backend });
    await direct.call(b, 'timer_set', { in: '2m', note: 'one' });
    await direct.call(b, 'timer_set', { in: '3m', note: 'two' });
    const ctxDirect = JSON.parse(await direct.call(b, 'get_channel_context', {}));
    expect(ctxDirect.abilities.timers).toEqual({ mine: 2, max: 16 });

    // 2. Module offering tools.timers with kept()
    const modTools = makeTools({
      kept: () => ({ watches: 0, schedules: 0, timers: 3 }),
      maxTimersPerTarget: 12,
      modules: [{ module: 'tools.timers', tools: TOOL_GROUP_DEFS.timers, handlers: timerToolHandlers(backend) }],
    });
    const ctxMod = JSON.parse(await modTools.call(b, 'get_channel_context', {}));
    expect(ctxMod.abilities.timers).toEqual({ mine: 3, max: 12 });

    // 3. Not offered -> null
    const none = makeTools({});
    const ctxNone = JSON.parse(await none.call(b, 'get_channel_context', {}));
    expect(ctxNone.abilities.timers).toBeNull();
  });
});
