import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { KernelTimers, ListenTimer, Origin, OwnerByRule, ScheduleView } from '@agents-io/protocol';
import { HostQueue, Router, WatchRegistry } from '@agents-io/session';
import { CommandError, LocalClient } from '../src/client.js';
import { FEATURES, HostService, type HostServiceDeps } from '../src/host.js';
import { LocalServer, type LocalHost } from '../src/local-server.js';
import { kernelContext, type KernelBackend } from '../src/modules.js';
import { DaemonRecords } from '../src/records.js';
import { cleanups, tmp } from './helpers.js';

function makeTimer(over: Partial<ListenTimer> = {}): ListenTimer {
  return {
    id: 'lt_1',
    target: 's:main',
    fireAt: 2_000_000,
    note: 'check build',
    state: 'armed',
    createdAt: 1_000_000,
    madeBy: 'session:s:main',
    ...over,
  };
}

function makeSchedule(over: Partial<ScheduleView> = {}): ScheduleView {
  return {
    id: 'sc_1',
    when: { everyMinutes: 30 },
    action: 'turn',
    target: { sessionKey: 's:main' },
    text: 'hourly ping',
    createdBy: 'owner',
    createdAt: 1_000_000,
    nextAt: 3_000_000,
    ...over,
  };
}

function makeHostService(timers?: HostServiceDeps['timers']) {
  const records = new DaemonRecords();
  const queue = new HostQueue();
  const watches = new WatchRegistry();
  const router = new Router({
    agents: [{ name: 'main', mode: 'interactive' }],
    defaultAgent: 'main',
    config: { version: '1', identities: [], bindings: [] },
    watches,
  });
  return new HostService({
    token: 'host-tok',
    router,
    queue,
    records,
    runs: { peerGone: () => {} } as never,
    deliver: async () => ({ ok: true, value: {} }),
    deliverUpdate: async () => ({ ok: true, value: {} }),
    ackMessage: async () => ({ ok: true, value: {} }),
    schedule: async () => ({ ok: true, value: {} }),
    ...(timers ? { timers } : {}),
    history: async () => ({ ok: true, value: {} }),
    createConversation: async () => ({ ok: true, value: {} }),
    prepareSession: () => ({ ok: true, value: {} }),
    redispatch: async () => ({ ok: true, value: {} }),
    compactSession: async () => ({ ok: true, value: {} }),
    prewarmSession: async () => ({ ok: true, value: {} }),
    backends: {
      ids: () => ['alpha'],
      verify: (tok) =>
        tok === 'aiob_rw'
          ? { id: 'alpha', keyId: 'k1', access: 'readwrite' }
          : tok === 'aiob_ro'
            ? { id: 'alpha', keyId: 'k2', access: 'read' }
            : undefined,
      current: () => true,
      history: () => false,
    },
    log: () => {},
  });
}

function makePeer(id = 'p1') {
  return {
    id,
    send: () => {},
    request: async () => ({ ok: true, value: {} }),
    signal: new AbortController().signal,
  };
}

describe('HostService timers.wake surface, PB-1 / PB-7 gating, and FEATURES', () => {
  it('advertises timers.wake in FEATURES and host.hello #PR-1', async () => {
    expect(FEATURES).toContain('timers.wake');
    const host = makeHostService();
    const peer = makePeer();
    const res = await host.handle(peer as never, { v: 1, type: 'host.hello', id: '1', token: 'host-tok', name: 'console' });
    expect(res.ok).toBe(true);
    expect((res as { ok: true; value: { features: string[] } }).value.features).toContain('timers.wake');
  });

  it('dispatches all 6 host frames, surfaces structured errors, and answers not_implemented without deps.timers #PB-1 #WN-3', async () => {
    const bare = makeHostService(undefined);
    const p0 = makePeer('p0');
    await bare.handle(p0 as never, { v: 1, type: 'host.hello', id: '0', token: 'host-tok', name: 'h0' });
    for (const f of [
      { v: 1, type: 'timers.list', id: '1' },
      { v: 1, type: 'timer.pause', id: '2', timerId: 'lt_1' },
      { v: 1, type: 'timer.resume', id: '3', timerId: 'lt_1' },
      { v: 1, type: 'timer.cancel', id: '4', timerId: 'lt_1' },
      { v: 1, type: 'schedule.pause', id: '5', scheduleId: 'sc_1' },
      { v: 1, type: 'schedule.resume', id: '6', scheduleId: 'sc_1' },
    ] as const) {
      expect(await bare.handle(p0 as never, f)).toMatchObject({ ok: false, code: 'not_implemented' });
    }

    const t1 = makeTimer();
    const s1 = makeSchedule();
    const host = makeHostService({
      list: (f) => ({
        ok: true,
        value: {
          timers: f.sessionKey ? [t1].filter((x) => x.target === f.sessionKey) : [t1],
          schedules: f.sessionKey ? [s1].filter((x) => x.target?.sessionKey === f.sessionKey) : [s1],
        },
      }),
      pauseTimer: (_host, f) =>
        f.timerId === 'lt_1'
          ? { ok: true, value: { timer: { ...t1, state: 'paused', pausedAt: 1_500_000, pauseReason: 'owner' } } }
          : { ok: false, code: 'not_found', message: `unknown timer ${f.timerId}` },
      resumeTimer: (_host, f) => {
        if (f.timerId === 'lt_bad') throw Object.assign(new Error('timer is not paused'), { code: 'bad_state' });
        return { ok: true, value: { timer: { ...t1, state: 'armed' } } };
      },
      cancelTimer: (_host, f) => ({ ok: true, value: { timer: { ...t1, id: f.timerId, state: 'cancelled', cancelledAt: 1_600_000 } } }),
      pauseSchedule: (_host, f) => ({ ok: true, value: { schedule: { ...s1, id: f.scheduleId, paused: true, pausedAt: 1_500_000, pauseReason: 'owner' } } }),
      resumeSchedule: (_host, f) => {
        if (f.scheduleId === 'sc_exp') throw Object.assign(new Error('one-shot schedule expired while paused'), { code: 'expired' });
        return { ok: true, value: { schedule: { ...s1, id: f.scheduleId, paused: false } } };
      },
    });
    const peer = makePeer('p1');
    await host.handle(peer as never, { v: 1, type: 'host.hello', id: '0', token: 'host-tok', name: 'h1' });

    expect(await host.handle(peer as never, { v: 1, type: 'timers.list', id: '1', sessionKey: 's:main' })).toEqual({
      ok: true,
      value: { timers: [t1], schedules: [s1] },
    });
    expect(await host.handle(peer as never, { v: 1, type: 'timer.pause', id: '2', timerId: 'lt_1' })).toMatchObject({
      ok: true,
      value: { timer: { id: 'lt_1', state: 'paused', pauseReason: 'owner' } },
    });
    expect(await host.handle(peer as never, { v: 1, type: 'timer.pause', id: '2b', timerId: 'lt_missing' })).toMatchObject({
      ok: false,
      code: 'not_found',
    });
    expect(await host.handle(peer as never, { v: 1, type: 'timer.resume', id: '3', timerId: 'lt_bad' })).toMatchObject({
      ok: false,
      code: 'bad_state',
      message: 'timer is not paused',
    });
    expect(await host.handle(peer as never, { v: 1, type: 'timer.resume', id: '3b', timerId: 'lt_1' })).toMatchObject({
      ok: true,
      value: { timer: { id: 'lt_1', state: 'armed' } },
    });
    expect(await host.handle(peer as never, { v: 1, type: 'timer.cancel', id: '4', timerId: 'lt_1' })).toMatchObject({
      ok: true,
      value: { timer: { id: 'lt_1', state: 'cancelled' } },
    });
    expect(await host.handle(peer as never, { v: 1, type: 'schedule.pause', id: '5', scheduleId: 'sc_1' })).toMatchObject({
      ok: true,
      value: { schedule: { id: 'sc_1', paused: true, pauseReason: 'owner' } },
    });
    expect(await host.handle(peer as never, { v: 1, type: 'schedule.resume', id: '6', scheduleId: 'sc_exp' })).toMatchObject({
      ok: false,
      code: 'expired',
    });
    expect(await host.handle(peer as never, { v: 1, type: 'schedule.resume', id: '6b', scheduleId: 'sc_1' })).toMatchObject({
      ok: true,
      value: { schedule: { id: 'sc_1', paused: false } },
    });
  });

  it('refuses all 6 host frames on both readwrite (PB-1) and read-only (PB-7) backend keys #PB-1 #PB-7', async () => {
    const host = makeHostService({
      list: () => ({ ok: true, value: { timers: [], schedules: [] } }),
      pauseTimer: () => ({ ok: true, value: { timer: makeTimer({ state: 'paused' }) } }),
      resumeTimer: () => ({ ok: true, value: { timer: makeTimer() } }),
      cancelTimer: () => ({ ok: true, value: { timer: makeTimer({ state: 'cancelled' }) } }),
      pauseSchedule: () => ({ ok: true, value: { schedule: makeSchedule({ paused: true }) } }),
      resumeSchedule: () => ({ ok: true, value: { schedule: makeSchedule({ paused: false }) } }),
    });
    const frames = [
      { v: 1, type: 'timers.list', id: '1' },
      { v: 1, type: 'timer.pause', id: '2', timerId: 'lt_1' },
      { v: 1, type: 'timer.resume', id: '3', timerId: 'lt_1' },
      { v: 1, type: 'timer.cancel', id: '4', timerId: 'lt_1' },
      { v: 1, type: 'schedule.pause', id: '5', scheduleId: 'sc_1' },
      { v: 1, type: 'schedule.resume', id: '6', scheduleId: 'sc_1' },
    ] as const;

    const rwPeer = makePeer('rw');
    expect((await host.handle(rwPeer as never, { v: 1, type: 'host.hello', id: 'h1', token: 'aiob_rw', name: 'backend-rw' })).ok).toBe(true);
    for (const f of frames) {
      expect(await host.handle(rwPeer as never, f)).toMatchObject({ ok: false, code: 'forbidden' });
    }

    const roPeer = makePeer('ro');
    expect((await host.handle(roPeer as never, { v: 1, type: 'host.hello', id: 'h2', token: 'aiob_ro', name: 'backend-ro' })).ok).toBe(true);
    for (const f of frames) {
      expect(await host.handle(roPeer as never, f)).toEqual({ ok: false, code: 'forbidden', message: 'this key is read-only' });
    }
  });
});

describe('LocalServer and LocalClient timer frames', () => {
  it('routes listen.timer.{add(omitted target),pause,resume} and host timers/schedule frames end-to-end #WN-3 #HX-12', async () => {
    const dir = tmp('aio-timers-sock-');
    const sock = join(dir, 'aio.sock');
    const t1 = makeTimer();
    const s1 = makeSchedule();
    const receivedAddTargets: Array<string | undefined> = [];

    const hostService = makeHostService({
      list: () => ({ ok: true, value: { timers: [t1], schedules: [s1] } }),
      pauseTimer: () => ({ ok: true, value: { timer: { ...t1, state: 'paused', pausedAt: 1_500_000, pauseReason: 'owner' } } }),
      resumeTimer: () => ({ ok: true, value: { timer: { ...t1, state: 'armed' } } }),
      cancelTimer: () => ({ ok: true, value: { timer: { ...t1, state: 'cancelled', cancelledAt: 1_700_000 } } }),
      pauseSchedule: () => ({ ok: true, value: { schedule: { ...s1, paused: true, pausedAt: 1_500_000, pauseReason: 'owner' } } }),
      resumeSchedule: () => ({ ok: true, value: { schedule: { ...s1, paused: false } } }),
    });

    const localHost: LocalHost = {
      sessions: () => [],
      localOrigin: () => ({ kind: 'human', principal: { id: 'local:me', labels: ['owner'] }, evidence: 'device_only', via: 'local', adapter: 'local' }),
      command: async () => ({ ok: true, value: {} }),
      subscribe: () => ({ head: 0, unsubscribe: () => {} }) as never,
      addWatch: async () => ({ ok: false, code: 'unsupported', message: 'no' }),
      removeWatch: async () => ({ ok: false, code: 'unsupported', message: 'no' }),
      listWatches: () => [],
      hostFrames: hostService,
      listenFrames: {
        tell: async () => ({ ok: false, code: 'unsupported', message: 'no' }),
        ask: async () => ({ ok: false, code: 'unsupported', message: 'no' }),
        add: async () => ({ ok: false, code: 'unsupported', message: 'no' }),
        list: () => ({ ok: false, code: 'unsupported', message: 'no' }),
        stopListener: async () => ({ ok: false, code: 'unsupported', message: 'no' }),
        next: async () => ({ ok: false, code: 'unsupported', message: 'no' }),
        consent: async () => ({ ok: false, code: 'unsupported', message: 'no' }),
        addTimer: async (_origin, f) => {
          receivedAddTargets.push(f.target);
          return { ok: true, value: makeTimer({ target: f.target ?? 's:self', note: f.note }) };
        },
        listTimers: () => ({ ok: true, value: [t1] }),
        cancelTimer: async () => ({ ok: true, value: makeTimer({ state: 'cancelled' }) }),
        pauseTimer: async (_origin, f) => {
          if (f.timerId === 'lt_throw') throw Object.assign(new Error('already paused'), { code: 'bad_state' });
          return { ok: true, value: makeTimer({ id: f.timerId, state: 'paused', pausedAt: 1_500_000, pauseReason: 'owner' }) };
        },
        resumeTimer: async (_origin, f) => {
          if (f.timerId === 'lt_limit') return { ok: false, code: 'forbidden', message: 'only owner may resume limit-paused timer' };
          return { ok: true, value: makeTimer({ id: f.timerId, state: 'armed' }) };
        },
      },
    };

    const srv = new LocalServer(localHost, sock);
    await srv.listen();
    cleanups.push(() => srv.close());

    const client = await LocalClient.connect(sock);
    cleanups.push(() => client.close());

    // Omitted target on listenTimerAdd passes through cleanly
    const added = await client.listenTimerAdd({ delayMs: 60_000, note: 'follow up' });
    expect(added.target).toBe('s:self');
    expect(receivedAddTargets).toEqual([undefined]);

    // Client pause/resume + structured error propagation
    expect(await client.listenTimerPause('lt_1')).toMatchObject({ id: 'lt_1', state: 'paused', pauseReason: 'owner' });
    await expect(client.listenTimerPause('lt_throw')).rejects.toSatisfy(
      (e: unknown) => e instanceof CommandError && e.code === 'bad_state' && e.message.includes('already paused'),
    );
    expect(await client.listenTimerResume('lt_1')).toMatchObject({ id: 'lt_1', state: 'armed' });
    await expect(client.listenTimerResume('lt_limit')).rejects.toMatchObject({ code: 'forbidden' });

    // Host frames over LocalClient after host.hello
    const hostClient = await LocalClient.connect(sock);
    cleanups.push(() => hostClient.close());
    await hostClient.hello({ token: 'host-tok', name: 'cli-test' });
    expect(await hostClient.timersList({ sessionKey: 's:main', includeEnded: true })).toEqual({ timers: [t1], schedules: [s1] });
    expect(await hostClient.timerPause('lt_1')).toMatchObject({ timer: { id: 'lt_1', state: 'paused' } });
    expect(await hostClient.timerResume('lt_1')).toMatchObject({ timer: { id: 'lt_1', state: 'armed' } });
    expect(await hostClient.timerCancel('lt_1')).toMatchObject({ timer: { id: 'lt_1', state: 'cancelled' } });
    expect(await hostClient.schedulePause('sc_1')).toMatchObject({ schedule: { id: 'sc_1', paused: true } });
    expect(await hostClient.scheduleResume('sc_1')).toMatchObject({ schedule: { id: 'sc_1', paused: false } });

    // Confirm CommandError type for rejected host call
    expect(new CommandError('expired', 'x').code).toBe('expired');
  });
});

describe('KernelContext.timers ID-10 gating and ambiguous tie-breaking', () => {
  const ownerBy: OwnerByRule[] = [{ tenant: 'acme', user: 'alice' }];
  const validOwner: Origin = {
    kind: 'human',
    principal: { id: 'acme:alice', labels: ['owner'] },
    evidence: 'platform_signed',
    via: 'display:web',
    adapter: 'display',
    by: { tenant: 'acme', user: 'alice', via: 'web' },
  };
  const peerOrigin: Origin = {
    kind: 'peer',
    principal: { id: 'external:bot', labels: ['external'] },
    evidence: 'device_only',
    via: 'module:display',
    adapter: 'display',
  };

  function makeBackend(timers?: KernelTimers): KernelBackend {
    return {
      ready: () => true,
      log: () => {},
      owner: () => ({ principals: ['acme:alice'] }),
      allOwners: () => ['acme:alice'],
      ...(timers ? { timers } : {}),
    } as unknown as KernelBackend;
  }

  it('throws clean not_implemented when backend.timers is absent, validates draft timing, and allows builtin local owner via allOwners #ID-10', async () => {
    const ctx = kernelContext('display', makeBackend(undefined), ownerBy, false);
    await expect(ctx.timers!.add('s:main', { delayMs: 60_000, note: 'hi' })).rejects.toMatchObject({ code: 'not_implemented' });
    await expect(ctx.timers!.add('s:main', { delayMs: -5, note: 'neg' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(ctx.timers!.add('s:main', { delayMs: Number.NaN, note: 'nan' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(ctx.timers!.add('s:main', { fireAt: -1, note: 'neg-at' })).rejects.toMatchObject({ code: 'bad_request' });
    expect(() => ctx.timers!.list('s:main')).toThrow(/not implemented/);
    await expect(ctx.timers!.cancel('s:main', 'lt_1')).rejects.toMatchObject({ code: 'not_implemented' });
    expect(() => ctx.timers!.listAll(validOwner)).toThrow(/not implemented/);
    await expect(ctx.timers!.pause(validOwner, 'lt_1')).rejects.toMatchObject({ code: 'not_implemented' });

    // Built-in module using local owner origin (`local:me`) works when `allOwners()` includes it alongside configured `policy.owners`.
    const builtinBackend = {
      ready: () => true,
      log: () => {},
      owner: () => ({ principals: ['acme:alice'] }),
      allOwners: () => ['acme:alice', 'local:me'],
      timers: {
        add: async () => makeTimer(),
        list: () => ({ timers: [], streak: { count: 0, max: 5 } }),
        cancel: async () => makeTimer({ state: 'cancelled' }),
        listAll: () => ({ timers: [], schedules: [] }),
        pause: async () => ({ kind: 'timer' as const, timer: makeTimer({ state: 'paused' }) }),
        resume: async () => ({ kind: 'timer' as const, timer: makeTimer() }),
        cancelAs: async () => ({ kind: 'timer' as const, timer: makeTimer({ state: 'cancelled' }) }),
      },
    } as unknown as KernelBackend;
    const localOwner: Origin = {
      kind: 'human',
      principal: { id: 'local:me', labels: ['owner'] },
      evidence: 'device_only',
      via: 'local',
      adapter: 'local',
    };
    const builtinCtx = kernelContext('console', builtinBackend, undefined, true);
    expect(builtinCtx.timers!.listAll(localOwner)).toEqual({ timers: [], schedules: [] });
  });

  it('exposes internalBlobs only when builtin is true and keeps public blobs write-only #ID-10 #PB-6', async () => {
    const backend = {
      ready: () => true,
      log: () => {},
      statBlob: async () => ({ size: 5, mime: 'text/plain', name: 'x.txt' }),
      readBlobChunk: async () => ({ bytes: new Uint8Array([1, 2]), totalSize: 5, mime: 'text/plain', name: 'x.txt' }),
    } as unknown as KernelBackend;
    const thirdParty = kernelContext('third-party', backend, undefined, false);
    expect(thirdParty.internalBlobs).toBeUndefined();
    expect(Object.keys(thirdParty.blobs)).toEqual(['put']);

    const builtin = kernelContext('executors', backend, undefined, true);
    expect(builtin.internalBlobs).toBeDefined();
    expect(Object.keys(builtin.blobs)).toEqual(['put']);
    expect(await builtin.internalBlobs!.stat('sha256:' + 'a'.repeat(64))).toEqual({ size: 5, mime: 'text/plain', name: 'x.txt' });
    expect(await builtin.internalBlobs!.readChunk('sha256:' + 'a'.repeat(64), 0, 2)).toEqual({
      bytes: new Uint8Array([1, 2]),
      totalSize: 5,
      mime: 'text/plain',
      name: 'x.txt',
    });
  });

  it('strictly enforces ID-10 and human owner standing on listAll, pause, resume, cancelAs #ID-10', async () => {
    const calls: string[] = [];
    const t1 = makeTimer({ id: 'shared_id' });
    const s1 = makeSchedule({ id: 'shared_id' });
    const tOnly = makeTimer({ id: 'lt_only' });
    const backendTimers: KernelTimers = {
      add: async (sk, d) => {
        calls.push(`add:${sk}:${d.note}`);
        return makeTimer({ target: sk, note: d.note });
      },
      list: (sk) => {
        calls.push(`list:${sk}`);
        return { timers: [tOnly], streak: { count: 1, max: 5 } };
      },
      cancel: async (sk, id) => {
        calls.push(`cancel:${sk}:${id}`);
        return makeTimer({ id, state: 'cancelled' });
      },
      listAll: () => ({ timers: [t1, tOnly], schedules: [s1] }),
      pause: async (_o, id, kind) => {
        calls.push(`pause:${kind}:${id}`);
        return kind === 'schedule' ? { kind: 'schedule', schedule: { ...s1, id, paused: true } } : { kind: 'timer', timer: { ...t1, id, state: 'paused' } };
      },
      resume: async (_o, id, kind) => {
        calls.push(`resume:${kind}:${id}`);
        return kind === 'schedule' ? { kind: 'schedule', schedule: { ...s1, id, paused: false } } : { kind: 'timer', timer: { ...t1, id, state: 'armed' } };
      },
      cancelAs: async (_o, id, kind) => {
        calls.push(`cancelAs:${kind}:${id}`);
        return kind === 'schedule' ? { kind: 'schedule', scheduleId: id, removed: true } : { kind: 'timer', timer: { ...t1, id, state: 'cancelled' } };
      },
    };

    const ctx = kernelContext('display', makeBackend(backendTimers), ownerBy, false);

    // Agent-scoped methods delegate directly
    expect(await ctx.timers!.add('s:main', { delayMs: 60_000, note: 'ping' })).toMatchObject({ note: 'ping' });
    expect(ctx.timers!.list('s:main')).toEqual({ timers: [tOnly], streak: { count: 1, max: 5 } });
    expect(await ctx.timers!.cancel('s:main', 'lt_only')).toMatchObject({ state: 'cancelled' });

    // Refused origins:
    const badOrigins: Origin[] = [
      // Missing origin.by
      { ...validOwner, by: undefined },
      // link: in by.via
      { ...validOwner, by: { tenant: 'acme', user: 'alice', via: 'link:relay' } },
      // link: in by.user
      { ...validOwner, by: { tenant: 'acme', user: 'link:alice', via: 'web' } },
      // Mismatched ownerBy
      { ...validOwner, by: { tenant: 'other', user: 'alice', via: 'web' } },
      // Non-owner principal
      { ...validOwner, principal: { id: 'acme:bob', labels: ['owner'] } },
      // Missing owner label
      { ...validOwner, principal: { id: 'acme:alice', labels: [] } },
      // Valid peer (not human!)
      peerOrigin,
      // System origin
      { kind: 'system', principal: null, evidence: 'none', via: 'timer:lt_1', adapter: 'timer' },
    ];

    for (const bad of badOrigins) {
      expect(() => ctx.timers!.listAll(bad)).toThrow(/refused origin|requires an owner origin/);
      await expect(ctx.timers!.pause(bad, 'lt_only')).rejects.toThrow(/refused origin|requires an owner origin/);
      await expect(ctx.timers!.resume(bad, 'lt_only')).rejects.toThrow(/refused origin|requires an owner origin/);
      await expect(ctx.timers!.cancelAs(bad, 'lt_only')).rejects.toThrow(/refused origin|requires an owner origin/);
    }

    // Module without ownerBy cannot call owner methods at all (forged human origin)
    const noOwnerByCtx = kernelContext('untrusted', makeBackend(backendTimers), undefined, false);
    expect(() => noOwnerByCtx.timers!.listAll(validOwner)).toThrow(/refused origin/);

    // Verified owner succeeds on all 4 methods
    expect(ctx.timers!.listAll(validOwner)).toEqual({ timers: [t1, tOnly], schedules: [s1] });
    expect(await ctx.timers!.pause(validOwner, 'lt_only')).toMatchObject({ kind: 'timer', timer: { id: 'lt_only', state: 'paused' } });
    expect(await ctx.timers!.resume(validOwner, 'lt_only')).toMatchObject({ kind: 'timer', timer: { id: 'lt_only', state: 'armed' } });
    expect(await ctx.timers!.cancelAs(validOwner, 'lt_only')).toMatchObject({ kind: 'timer', timer: { id: 'lt_only', state: 'cancelled' } });

    // Ambiguous ID (matches both timer and schedule) refuses with code: 'ambiguous' when kind omitted
    await expect(ctx.timers!.pause(validOwner, 'shared_id')).rejects.toMatchObject({ code: 'ambiguous' });
    await expect(ctx.timers!.resume(validOwner, 'shared_id')).rejects.toMatchObject({ code: 'ambiguous' });
    await expect(ctx.timers!.cancelAs(validOwner, 'shared_id')).rejects.toMatchObject({ code: 'ambiguous' });

    // Explicit kind disambiguates cleanly
    expect(await ctx.timers!.pause(validOwner, 'shared_id', 'schedule')).toMatchObject({ kind: 'schedule', schedule: { id: 'shared_id', paused: true } });
    expect(await ctx.timers!.resume(validOwner, 'shared_id', 'timer')).toMatchObject({ kind: 'timer', timer: { id: 'shared_id', state: 'armed' } });
    expect(await ctx.timers!.cancelAs(validOwner, 'shared_id', 'schedule')).toMatchObject({ kind: 'schedule', scheduleId: 'shared_id', removed: true });
  });
});
