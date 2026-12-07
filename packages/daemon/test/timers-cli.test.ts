import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ListenTimer, ScheduleView } from '@agents-io/protocol';
import { HostQueue, Router, WatchRegistry } from '@agents-io/session';
import { DaemonRecords, HostService, LocalServer, type LocalHost } from '@agents-io/kernel';
import { commandHelp, main } from '../src/cli.js';
import { cleanups, daemon, tmp } from './helpers.js';

/** Run `main(argv, env)` capturing stdout/stderr without touching the process. */
async function runCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.map(String).join(' ')));
  try {
    const code = await main(argv, env);
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

function makeTimer(over: Partial<ListenTimer> = {}): ListenTimer {
  return {
    id: 'lt_1',
    target: 's:main',
    fireAt: Date.parse('2026-12-08T10:00:00.000Z'),
    note: 'check build',
    state: 'armed',
    createdAt: Date.parse('2026-12-08T09:00:00.000Z'),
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
    createdAt: Date.parse('2026-12-08T08:00:00.000Z'),
    nextAt: Date.parse('2026-12-08T09:30:00.000Z'),
    ...over,
  };
}

async function startStubServer() {
  const dir = tmp('aio-timers-cli-');
  const sock = join(dir, 'aio.sock');
  const token = 'test-host-token';
  writeFileSync(`${sock}.token`, token, { mode: 0o600 });

  const timers = new Map<string, ListenTimer>([
    ['lt_1', makeTimer({ id: 'lt_1', fireAt: Date.parse('2026-12-08T10:00:00.000Z'), note: 'check build' })],
    [
      'lt_paused',
      makeTimer({
        id: 'lt_paused',
        target: 's:other',
        fireAt: Date.parse('2026-12-08T09:15:00.000Z'),
        note: 'auto paused wake',
        state: 'paused',
        pausedAt: Date.parse('2026-12-08T09:10:00.000Z'),
        pauseReason: 'self_wake_limit',
      }),
    ],
    ['shared_id', makeTimer({ id: 'shared_id', fireAt: Date.parse('2026-12-08T11:00:00.000Z'), note: 'colliding timer' })],
  ]);

  const schedules = new Map<string, ScheduleView>([
    [
      'sc_1',
      makeSchedule({
        id: 'sc_1',
        nextAt: Date.parse('2026-12-08T09:30:00.000Z'),
        text: 'daily standup',
        lastFailure: { scheduledAt: Date.parse('2026-12-08T08:30:00.000Z'), at: Date.parse('2026-12-08T08:31:00.000Z'), reason: 'offline' },
      }),
    ],
    ['sc_expired', makeSchedule({ id: 'sc_expired', nextAt: null, paused: true, pausedAt: 1000, pauseReason: 'owner', text: 'old oneshot' })],
    ['shared_id', makeSchedule({ id: 'shared_id', nextAt: Date.parse('2026-12-08T10:30:00.000Z'), text: 'colliding schedule' })],
  ]);

  const records = new DaemonRecords();
  const queue = new HostQueue();
  const watches = new WatchRegistry();
  const router = new Router({ agents: [{ name: 'main', mode: 'interactive' }], defaultAgent: 'main', config: { version: '1', identities: [], bindings: [] }, watches });

  const hostService = new HostService({
    token,
    router,
    queue,
    records,
    runs: { peerGone: () => {} } as never,
    deliver: async () => ({ ok: true, value: {} }),
    deliverUpdate: async () => ({ ok: true, value: {} }),
    ackMessage: async () => ({ ok: true, value: {} }),
    schedule: async (_host, f) => {
      if (f.type === 'schedule.remove') {
        const existed = schedules.delete(f.scheduleId);
        return { ok: true, value: { scheduleId: f.scheduleId, removed: existed } };
      }
      return { ok: true, value: { schedules: [...schedules.values()] } };
    },
    timers: {
      list: (f) => ({
        ok: true,
        value: {
          timers: [...timers.values()].filter(
            (t) =>
              (!f.sessionKey || t.target === f.sessionKey) &&
              (f.includeEnded === true || t.state === 'armed' || t.state === 'paused'),
          ),
          schedules: [...schedules.values()].filter((s) => !f.sessionKey || s.target?.sessionKey === f.sessionKey),
        },
      }),
      pauseTimer: (_host, f) => {
        const cur = timers.get(f.timerId);
        if (!cur) return { ok: false, code: 'not_found', message: `unknown timer ${f.timerId}` };
        const next: ListenTimer = { ...cur, state: 'paused', pausedAt: Date.now(), pauseReason: 'owner' };
        timers.set(cur.id, next);
        return { ok: true, value: { timer: next } };
      },
      resumeTimer: (_host, f) => {
        const cur = timers.get(f.timerId);
        if (!cur) return { ok: false, code: 'not_found', message: `unknown timer ${f.timerId}` };
        const { pausedAt: _pa, pauseReason: _pr, ...rest } = cur;
        const next: ListenTimer = { ...rest, state: 'armed' };
        timers.set(cur.id, next);
        return { ok: true, value: { timer: next } };
      },
      cancelTimer: (_host, f) => {
        const cur = timers.get(f.timerId);
        if (!cur) return { ok: false, code: 'not_found', message: `unknown timer ${f.timerId}` };
        const next: ListenTimer = { ...cur, state: 'cancelled', cancelledAt: Date.now() };
        timers.set(cur.id, next);
        return { ok: true, value: { timer: next } };
      },
      pauseSchedule: (_host, f) => {
        const cur = schedules.get(f.scheduleId);
        if (!cur) return { ok: false, code: 'not_found', message: `unknown schedule ${f.scheduleId}` };
        const next: ScheduleView = { ...cur, paused: true, pausedAt: Date.now(), pauseReason: 'owner' };
        schedules.set(cur.id, next);
        return { ok: true, value: { schedule: next } };
      },
      resumeSchedule: (_host, f) => {
        const cur = schedules.get(f.scheduleId);
        if (!cur) return { ok: false, code: 'not_found', message: `unknown schedule ${f.scheduleId}` };
        if (f.scheduleId === 'sc_expired') return { ok: false, code: 'expired', message: 'one-shot schedule expired while paused' };
        const { pausedAt: _pa, pauseReason: _pr, ...rest } = cur;
        const next: ScheduleView = { ...rest, paused: false };
        schedules.set(cur.id, next);
        return { ok: true, value: { schedule: next } };
      },
    },
    history: async () => ({ ok: true, value: {} }),
    createConversation: async () => ({ ok: true, value: {} }),
    prepareSession: () => ({ ok: true, value: {} }),
    redispatch: async () => ({ ok: true, value: {} }),
    compactSession: async () => ({ ok: true, value: {} }),
    prewarmSession: async () => ({ ok: true, value: {} }),
    log: () => {},
  });

  let seq = 10;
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
        if (f.note === 'trigger-limit') return { ok: false, code: 'self_wake_limit', message: 'self-wake limit reached (5/5)' };
        if (f.note === 'trigger-shared') return { ok: false, code: 'shared_session', message: 'cannot arm timer on shared session' };
        const id = `lt_${++seq}`;
        const t = makeTimer({
          id,
          target: f.target ?? 's:main',
          fireAt: f.fireAt ?? Date.now() + (f.delayMs ?? 0),
          note: f.note,
          ...(f.clientId ? { clientId: f.clientId } : {}),
        });
        timers.set(id, t);
        return { ok: true, value: t };
      },
      listTimers: (_origin, f) => ({
        ok: true,
        value: [...timers.values()].filter(
          (t) => (!f.target || t.target === f.target) && (f.includeEnded === true || t.state === 'armed' || t.state === 'paused'),
        ),
      }),
      cancelTimer: async (_origin, f) => {
        const cur = timers.get(f.timerId);
        if (!cur) return { ok: false, code: 'not_found', message: `unknown timer ${f.timerId}` };
        const next: ListenTimer = { ...cur, state: 'cancelled', cancelledAt: Date.now() };
        timers.set(cur.id, next);
        return { ok: true, value: next };
      },
      pauseTimer: async (_origin, f) => {
        const cur = timers.get(f.timerId);
        if (!cur) return { ok: false, code: 'not_found', message: `unknown timer ${f.timerId}` };
        const next: ListenTimer = { ...cur, state: 'paused', pausedAt: Date.now(), pauseReason: 'owner' };
        timers.set(cur.id, next);
        return { ok: true, value: next };
      },
      resumeTimer: async (_origin, f) => {
        const cur = timers.get(f.timerId);
        if (!cur) return { ok: false, code: 'not_found', message: `unknown timer ${f.timerId}` };
        if (cur.pauseReason === 'self_wake_limit' && f.timerId === 'lt_paused') {
          return { ok: false, code: 'forbidden', message: 'only owner may resume limit-paused timer' };
        }
        const { pausedAt: _pa, pauseReason: _pr, ...rest } = cur;
        const next: ListenTimer = { ...rest, state: 'armed' };
        timers.set(cur.id, next);
        return { ok: true, value: next };
      },
    },
    handleSessionRpc: async (_token, op, raw) => {
      const body = (raw ?? {}) as Record<string, unknown>;
      if (op === 'caller.whoami') {
        return { ok: true, value: { session: 's:session-self', agent: 'main', machine: 'local', scope: 'session', isolated: false } };
      }
      if (op === 'listen.timer.add') {
        expect(body.target).toBeUndefined();
        const id = `lt_${++seq}`;
        const t = makeTimer({
          id,
          target: 's:session-self',
          fireAt: typeof body.fireAt === 'number' ? body.fireAt : Date.now() + Number(body.delayMs ?? 0),
          note: String(body.note ?? ''),
        });
        timers.set(id, t);
        return { ok: true, value: t };
      }
      if (op === 'listen.timer.list') {
        return { ok: true, value: [...timers.values()].filter((t) => t.target === 's:session-self') };
      }
      return { ok: false, code: 'unsupported', message: `unsupported ${op}` };
    },
  };

  const srv = new LocalServer(localHost, sock);
  await srv.listen();
  cleanups.push(() => srv.close());
  return { sock, timers, schedules };
}

describe('aio timer, aio listen timer alias, and aio timers CLI', () => {
  it('runs aio timer set/list/pause/resume/cancel, maps exit 65/77, rejects bad timestamps, isolates help, and omits target in session-token mode #HX-12 #RF-16', async () => {
    const { sock } = await startStubServer();

    // P2: `aio timer --help` and `aio watch --help` stay cleanly isolated
    expect(commandHelp('timer')).toContain('aio timer');
    expect(commandHelp('timer')).not.toContain('aio watch');
    expect(commandHelp('watch')).toContain('aio watch');
    expect(commandHelp('watch')).not.toContain('aio timer');

    // P1: reject negative and garbage timestamps instead of permissive Date.parse year-2001 coercion
    for (const bad of ['-10', '-5', 'foo-1', 'a:1', '-60s']) {
      await expect(runCli(['--socket', sock, 'timer', 'set', '--target', 's:main', '--', bad, 'bad note'])).rejects.toThrow(/bad delay or timestamp/);
      await expect(runCli(['--socket', sock, 'timer', 'set', '--target', 's:main', `--at=${bad}`, 'bad note'])).rejects.toThrow(/invalid timestamp/);
    }

    // P2: compound duration parity with host-mcp (`1h30m`)
    const compRes = await runCli(['--socket', sock, 'timer', 'set', '--target', 's:main', '1h30m', 'compound', '--json']);
    expect(compRes.code, compRes.err).toBe(0);
    expect(JSON.parse(compRes.out)).toMatchObject({ target: 's:main', note: 'compound' });

    // Owner set with --target and duration
    const setRes = await runCli(['--socket', sock, 'timer', 'set', '--target', 's:main', '10m', 'check', 'CI', '--id', 'ci-1', '--json']);
    expect(setRes.code, setRes.err).toBe(0);
    const created = JSON.parse(setRes.out) as ListenTimer;
    expect(created).toMatchObject({ target: 's:main', state: 'armed', note: 'check CI', clientId: 'ci-1' });

    // Owner set with --at ISO timestamp
    const atIso = '2026-12-08T15:00:00.000Z';
    const atRes = await runCli(['--socket', sock, 'timer', 'add', '--target', 's:main', '--at', atIso, 'release', 'check', '--json']);
    expect(atRes.code, atRes.err).toBe(0);
    expect(JSON.parse(atRes.out)).toMatchObject({ fireAt: Date.parse(atIso), note: 'release check' });

    // Pause, resume, cancel
    const pauseRes = await runCli(['--socket', sock, 'timer', 'pause', created.id, '--json']);
    expect(pauseRes.code, pauseRes.err).toBe(0);
    expect(JSON.parse(pauseRes.out)).toMatchObject({ id: created.id, state: 'paused', pauseReason: 'owner' });

    const resumeRes = await runCli(['--socket', sock, 'timer', 'resume', created.id, '--json']);
    expect(resumeRes.code, resumeRes.err).toBe(0);
    expect(JSON.parse(resumeRes.out)).toMatchObject({ id: created.id, state: 'armed' });

    const cancelRes = await runCli(['--socket', sock, 'timer', 'rm', created.id, '--json']);
    expect(cancelRes.code, cancelRes.err).toBe(0);
    expect(JSON.parse(cancelRes.out)).toMatchObject({ id: created.id, state: 'cancelled' });

    // Structured error exit codes: self_wake_limit -> 65, shared_session -> 77, forbidden -> 77
    const limRes = await runCli(['--socket', sock, 'timer', 'set', '--target', 's:main', '2m', 'trigger-limit', '--json']);
    expect(limRes.code).toBe(65);
    expect(JSON.parse(limRes.out)).toMatchObject({ ok: false, error: { code: 'self_wake_limit' } });

    const sharedRes = await runCli(['--socket', sock, 'timer', 'set', '--target', 's:main', '2m', 'trigger-shared', '--json']);
    expect(sharedRes.code).toBe(77);
    expect(JSON.parse(sharedRes.out)).toMatchObject({ ok: false, error: { code: 'shared_session' } });

    const forbRes = await runCli(['--socket', sock, 'timer', 'resume', 'lt_paused', '--json']);
    expect(forbRes.code).toBe(77);
    expect(JSON.parse(forbRes.out)).toMatchObject({ ok: false, error: { code: 'forbidden' } });

    // Session-token mode: no --target needed (wire omits target!)
    const prevPass = process.env.AIO_SESSION_PASS;
    process.env.AIO_SESSION_PASS = 'aios_h1_testtoken';
    try {
      const selfSet = await runCli(['--socket', sock, 'timer', 'set', '5m', 'self check', '--json']);
      expect(selfSet.code, selfSet.err).toBe(0);
      expect(JSON.parse(selfSet.out)).toMatchObject({ target: 's:session-self', note: 'self check' });
    } finally {
      if (prevPass === undefined) delete process.env.AIO_SESSION_PASS;
      else process.env.AIO_SESSION_PASS = prevPass;
    }

    // Compatible alias: `aio listen timer add <target> <delay> <note>` + pause/resume/cancel
    const aliasAdd = await runCli(['--socket', sock, 'listen', 'timer', 'add', 's:main', '2m', 'legacy alias', '--json']);
    expect(aliasAdd.code, aliasAdd.err).toBe(0);
    const aliasTimer = JSON.parse(aliasAdd.out) as ListenTimer;
    expect(aliasTimer).toMatchObject({ target: 's:main', note: 'legacy alias' });
    const aliasPause = await runCli(['--socket', sock, 'listen', 'timer', 'pause', aliasTimer.id, '--json']);
    expect(aliasPause.code).toBe(0);
    expect(JSON.parse(aliasPause.out)).toMatchObject({ id: aliasTimer.id, state: 'paused' });
    const aliasCancel = await runCli(['--socket', sock, 'listen', 'timer', 'cancel', aliasTimer.id, '--json']);
    expect(aliasCancel.code).toBe(0);
    expect(JSON.parse(aliasCancel.out)).toMatchObject({ id: aliasTimer.id, state: 'cancelled' });
  });

  it('runs aio timers owner overview, sorting, pause/resume/cancel, expired exit 65, extra-arg rejection, and ambiguous collision tie-breaking #PB-1 #WN-3', async () => {
    const { sock } = await startStubServer();

    // P2: reject unexpected positional arguments on `aio timers list <extra>`
    await expect(runCli(['--socket', sock, 'timers', 'list', 'unexpected'])).rejects.toThrow(/usage: aio timers/);

    // Unified table output: active rows sorted by due ascending, paused rows after active
    const tableRes = await runCli(['--socket', sock, 'timers']);
    expect(tableRes.code, tableRes.err).toBe(0);
    const lines = tableRes.out.split('\n');
    expect(lines[0]).toBe('KIND\tID\tTARGET\tSTATE\tDUE\tBY\tTEXT');
    // Active rows come before paused rows: sc_1 (09:30), lt_1 (10:00), shared_id sched (10:30), shared_id timer (11:00), then lt_paused (09:15 paused), sc_expired (never paused)
    const rowIds = lines.slice(1).map((l) => l.split('\t').slice(0, 2).join(':'));
    expect(rowIds).toEqual([
      'schedule:sc_1',
      'timer:lt_1',
      'schedule:shared_id',
      'timer:shared_id',
      'timer:lt_paused',
      'schedule:sc_expired',
    ]);
    expect(tableRes.out).toContain('lastFailure=offline');
    expect(tableRes.out).toContain('pauseReason=self_wake_limit');

    // JSON output returns { timers, schedules }
    const jsonRes = await runCli(['--socket', sock, 'timers', '--session', 's:main', '--json']);
    expect(jsonRes.code, jsonRes.err).toBe(0);
    const data = JSON.parse(jsonRes.out) as { timers: ListenTimer[]; schedules: ScheduleView[] };
    expect(data.timers.every((t) => t.target === 's:main')).toBe(true);
    expect(data.schedules.every((s) => s.target?.sessionKey === 's:main')).toBe(true);

    // Ambiguous ID without --kind fails with exit 65 and code 'ambiguous'
    const amb = await runCli(['--socket', sock, 'timers', 'pause', 'shared_id', '--json']);
    expect(amb.code).toBe(65);
    expect(JSON.parse(amb.out)).toMatchObject({ ok: false, error: { code: 'ambiguous' } });
    expect(amb.err).toContain('--kind');

    // Disambiguated with --kind timer and --kind schedule succeeds
    const pauseSharedTimer = await runCli(['--socket', sock, 'timers', 'pause', 'shared_id', '--kind', 'timer', '--json']);
    expect(pauseSharedTimer.code, pauseSharedTimer.err).toBe(0);
    expect(JSON.parse(pauseSharedTimer.out)).toMatchObject({ timer: { id: 'shared_id', state: 'paused' } });

    const pauseSharedSched = await runCli(['--socket', sock, 'timers', 'pause', 'shared_id', '--kind', 'schedule', '--json']);
    expect(pauseSharedSched.code, pauseSharedSched.err).toBe(0);
    expect(JSON.parse(pauseSharedSched.out)).toMatchObject({ schedule: { id: 'shared_id', paused: true } });

    // Auto-resolution when ID is unique (timer or schedule)
    const resumePausedTimer = await runCli(['--socket', sock, 'timers', 'resume', 'lt_paused', '--json']);
    expect(resumePausedTimer.code, resumePausedTimer.err).toBe(0);
    expect(JSON.parse(resumePausedTimer.out)).toMatchObject({ timer: { id: 'lt_paused', state: 'armed' } });

    const pauseUniqueSched = await runCli(['--socket', sock, 'timers', 'pause', 'sc_1', '--json']);
    expect(pauseUniqueSched.code, pauseUniqueSched.err).toBe(0);
    expect(JSON.parse(pauseUniqueSched.out)).toMatchObject({ schedule: { id: 'sc_1', paused: true } });

    // Expired schedule resume returns exit 65 code: 'expired'
    const expRes = await runCli(['--socket', sock, 'timers', 'resume', 'sc_expired', '--json']);
    expect(expRes.code).toBe(65);
    expect(JSON.parse(expRes.out)).toMatchObject({ ok: false, error: { code: 'expired' } });

    // Missing ID returns not_found
    const missing = await runCli(['--socket', sock, 'timers', 'cancel', 'does_not_exist', '--json']);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.out)).toMatchObject({ ok: false, error: { code: 'not_found' } });

    // Cancel unique timer and remove unique schedule
    const cancelTimer = await runCli(['--socket', sock, 'timers', 'cancel', 'lt_1', '--json']);
    expect(cancelTimer.code, cancelTimer.err).toBe(0);
    expect(JSON.parse(cancelTimer.out)).toMatchObject({ timer: { id: 'lt_1', state: 'cancelled' } });

    const removeSched = await runCli(['--socket', sock, 'timers', 'rm', 'sc_1', '--json']);
    expect(removeSched.code, removeSched.err).toBe(0);
    expect(JSON.parse(removeSched.out)).toEqual({ scheduleId: 'sc_1', removed: true });
  });

  it('works against a real Gateway for aio timer set/list/cancel and aio listen timer alias #WN-3', async () => {
    const w = await daemon();
    const sock = w.config.socketPath;

    const setRes = await runCli(['--socket', sock, 'timer', 'set', '--target', 'main', '2m', 'real gateway wake', '--json']);
    expect(setRes.code, setRes.err).toBe(0);
    const t = JSON.parse(setRes.out) as ListenTimer;
    expect(t).toMatchObject({ target: 'main', state: 'armed', note: 'real gateway wake' });

    const listRes = await runCli(['--socket', sock, 'timer', 'list', '--target', 'main', '--json']);
    expect(listRes.code, listRes.err).toBe(0);
    const list = JSON.parse(listRes.out) as ListenTimer[];
    expect(list.some((x) => x.id === t.id)).toBe(true);

    const cancelRes = await runCli(['--socket', sock, 'timer', 'cancel', t.id, '--json']);
    expect(cancelRes.code, cancelRes.err).toBe(0);
    expect(JSON.parse(cancelRes.out)).toMatchObject({ id: t.id, state: 'cancelled' });

    const aliasRes = await runCli(['--socket', sock, 'listen', 'timer', 'add', 'main', '2m', 'alias gateway wake', '--json']);
    expect(aliasRes.code, aliasRes.err).toBe(0);
    const t2 = JSON.parse(aliasRes.out) as ListenTimer;
    expect(t2).toMatchObject({ target: 'main', state: 'armed', note: 'alias gateway wake' });
    const aliasCancel = await runCli(['--socket', sock, 'listen', 'timer', 'cancel', t2.id, '--json']);
    expect(aliasCancel.code, aliasCancel.err).toBe(0);
  });

  it('works end-to-end against a real Gateway for aio timers list/pause/resume/cancel across timers and schedules #WN-3 #SC-1', async () => {
    const w = await daemon();
    const sock = w.config.socketPath;

    const tSet = await runCli(['--socket', sock, 'timer', 'set', '--target', 'main', '5m', 'combined real timer', '--json']);
    expect(tSet.code, tSet.err).toBe(0);
    const t = JSON.parse(tSet.out) as ListenTimer;

    const sAdd = await runCli(['--socket', sock, 'schedule', 'add', '--id', 'sc_combined', '--every', '15', '--session', 'main', '--text', 'combined real sched', '--json']);
    expect(sAdd.code, sAdd.err).toBe(0);

    const listed = await runCli(['--socket', sock, 'timers', '--json']);
    expect(listed.code, listed.err).toBe(0);
    const parsed = JSON.parse(listed.out) as { timers: ListenTimer[]; schedules: ScheduleView[] };
    expect(parsed.timers.some((x) => x.id === t.id && x.state === 'armed')).toBe(true);
    expect(parsed.schedules.some((x) => x.id === 'sc_combined' && !x.paused)).toBe(true);

    const pTimer = await runCli(['--socket', sock, 'timers', 'pause', t.id, '--json']);
    expect(pTimer.code, pTimer.err).toBe(0);
    expect(JSON.parse(pTimer.out)).toMatchObject({ timer: { id: t.id, state: 'paused', pauseReason: 'owner' } });

    const rTimer = await runCli(['--socket', sock, 'timers', 'resume', t.id, '--json']);
    expect(rTimer.code, rTimer.err).toBe(0);
    expect(JSON.parse(rTimer.out)).toMatchObject({ timer: { id: t.id, state: 'armed' } });

    const pSched = await runCli(['--socket', sock, 'timers', 'pause', 'sc_combined', '--json']);
    expect(pSched.code, pSched.err).toBe(0);
    expect(JSON.parse(pSched.out)).toMatchObject({ schedule: { id: 'sc_combined', paused: true, pauseReason: 'owner' } });

    const rSched = await runCli(['--socket', sock, 'timers', 'resume', 'sc_combined', '--json']);
    expect(rSched.code, rSched.err).toBe(0);
    expect(JSON.parse(rSched.out)).toMatchObject({ schedule: { id: 'sc_combined' } });
    expect(JSON.parse(rSched.out).schedule.paused).toBeFalsy();

    const cTimer = await runCli(['--socket', sock, 'timers', 'cancel', t.id, '--json']);
    expect(cTimer.code, cTimer.err).toBe(0);
    expect(JSON.parse(cTimer.out)).toMatchObject({ timer: { id: t.id, state: 'cancelled' } });

    const cSched = await runCli(['--socket', sock, 'timers', 'cancel', 'sc_combined', '--json']);
    expect(cSched.code, cSched.err).toBe(0);
    expect(JSON.parse(cSched.out)).toEqual({ scheduleId: 'sc_combined', removed: true });
  });
});
