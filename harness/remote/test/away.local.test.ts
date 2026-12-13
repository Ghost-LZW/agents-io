import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXEC_CLOSE, execCid, type HarnessEvent, type HarnessSession, type InputRecord } from '@agents-io/protocol';
import type { KernelContext } from '@agents-io/protocol';
import { AWAY_GRACE_LINK_MS, AWAY_GRACE_START_MS } from '../src/host.js';
import { placedAdapter } from '../src/feature.js';
import { RemoteHarness } from '../src/session.js';
import { enrolled, FakeLink, FakeLog, hello, newHost, tmp, observeSessionKey } from './helpers.js';

/*
 * A remote instance while its machine is away and across a host restart (docs/design/host-executor
 * §9.3, §9.4, §7.3, §4.5), without sockets: its availability follows the machine's link; it keeps
 * its queue and adopts the turn the log shows running on the machine; `detach` sends nothing; a
 * revoke closes the link at once and ends what was sent there.
 */

const KEY = 'chat:away';
const RUN = { harness: 'claude-a', model: 'm', profile: 'default' };
const input = (inputId: string): InputRecord => ({ inputId, origin: { kind: 'human', principal: null, evidence: 'none', via: 'test', adapter: 'test' }, content: [{ type: 'text', text: 'hi' }], replyRoute: null, channelContext: {} });

function harness(h: ReturnType<typeof newHost>) {
  return new RemoteHarness({ name: 'claude-a', launch: { machine: 'box-a', target: 'fake' }, kernel: { db: h.db, events: (k, from) => h.log.events(k, from ?? 0) }, log: () => {}, openDeadlineMs: 50 });
}

/** The next event of a session's stream, or undefined after `ms`. */
async function next(s: HarnessSession, ms = 200): Promise<HarnessEvent | undefined> {
  const it = s.events[Symbol.asyncIterator]();
  return Promise.race([it.next().then((r) => (r.done ? undefined : r.value)), new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
}

const outbox = (h: ReturnType<typeof newHost>) => h.db.prepare('SELECT op, state FROM module_executors_outbox ORDER BY n').all() as { op: string; state: string }[];

describe('remote instance: away, restart, revoke (host-executor §9.3, §9.4, §7.3, §4.5)', () => {
  it('is away until its machine is live, says so when that changes, and keeps its queue across a restart #HX-9', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const rh = harness(h);
    expect(rh.keepsQueue).toBe(true);
    expect(rh.adopts).toBe(true);
    const av = rh.availabilityOf(KEY)!;
    expect(av.state()).toBe('away');
    const first = av.since();
    expect(first).toEqual(expect.any(Number));
    expect(av.expireAfterMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(av.awayNotice()).toBe('box-a is offline. Your message is queued and will run when it is back.');
    const heard: string[] = [];
    const off = av.on((s) => heard.push(s));

    const link = new FakeLink(h.host, machineId);
    link.connect(hello());
    link.live = true;
    h.host.becameLive(link);
    expect(av.state()).toBe('ready');
    expect(av.since()).toBeUndefined();
    link.close(1001, 'gone');
    expect(av.state()).toBe('away');
    expect(av.since()).toBeGreaterThanOrEqual(first!);
    expect(heard).toEqual(['ready', 'away']);
    off();

    // A machine that is not approved is not waited for: its open says why.
    const other = new RemoteHarness({ name: 'x', launch: { machine: 'nobody', target: 'fake' }, kernel: { db: h.db, events: h.log.events }, log: () => {} });
    expect(other.availabilityOf(KEY)!.state()).toBe('ready');
  });

  it('tells a sender only after the machine had its chance to dial again, and never while the host stops #HX-9', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const av = harness(h).availabilityOf(KEY)!;
    // Never linked in this process (the host just started): the executor's redial backoff reaches 60 s.
    expect(av.noticeAt!() - av.since()!).toBe(AWAY_GRACE_START_MS);
    const link = new FakeLink(h.host, machineId);
    link.connect(hello());
    link.live = true;
    h.host.becameLive(link);
    expect(av.noticeAt!()).toBe(0);
    link.close(1001, 'gone');
    expect(av.noticeAt!() - av.since()!).toBe(AWAY_GRACE_LINK_MS);
    h.host.stop();
    expect(av.noticeAt!()).toBe(Number.POSITIVE_INFINITY);
  });

  it('a daemon that does not serve executors never waits: ready, and the open says why, a pinned session too #HX-9', async () => {
    const h = newHost();
    await enrolled(h.host);
    // Pinned while the section was there; then it was removed (the kernel says the module is off).
    await harness(h).open({ sessionKey: KEY, generation: 1, cwd: '/', run: RUN });
    h.host.publicUrl = undefined;
    const rh = new RemoteHarness({ name: 'claude-a', launch: { machine: 'box-a', target: 'fake' }, kernel: { db: h.db, events: (k, from) => h.log.events(k, from ?? 0), moduleOn: (id) => id !== 'executors' }, log: () => {} });
    expect(rh.availabilityOf(KEY)!.state()).toBe('ready');
    expect(rh.availabilityOf(KEY)!.since()).toBeUndefined();
    await expect(rh.open({ sessionKey: KEY, generation: 1, cwd: '/', run: RUN })).rejects.toThrow(/does not serve executors/);
  });

  it('after a host restart adopts the turn the log shows running there (once), before anything the machine replays #HX-8 #HX-9', async () => {
    const file = join(tmp(), 'log.db');
    const log = new FakeLog();
    const h1 = newHost({ file, log });
    await enrolled(h1.host);
    const s1 = await harness(h1).open({ sessionKey: KEY, generation: 1, cwd: '/', run: RUN });
    // The lane's durable dispatch: turn.started in the log with the outbox row; then the host stops.
    log.append(KEY, { ts: 10, turnId: 't1', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't1', inputIds: ['in_1'], replyRoute: null, initiator: 'host' } });
    (s1 as unknown as { prepareTurn(t: string, i: InputRecord[]): void }).prepareTurn('t1', [input('in_1')]);
    const older = { turnId: 'o:a', level: 'primary', audience: 'status', durability: 'durable' } as const;
    log.append(KEY, { ...older, ts: 1, body: { t: 'turn.started', turnId: older.turnId, inputIds: [], replyRoute: null, initiator: 'foreign' } });
    log.append(KEY, { ...older, ts: 2, body: { t: 'turn.completed', turnId: older.turnId, status: 'completed' } });
    expect(outbox(h1)).toEqual([
      { op: 'open', state: 'queued' },
      { op: 'startTurn', state: 'queued' },
    ]);

    // The next process on the same database (the restarted host).
    const h2 = newHost({ file, log });
    h2.host.publicUrl = undefined; // the listener comes up after the lanes adopt (§7.3)
    const rh2 = harness(h2);
    const s2 = await rh2.open({ sessionKey: KEY, generation: 2, cwd: '/', run: RUN });
    expect(await next(s2)).toMatchObject({ turnId: 't1', body: { t: 'turn.adopted', turnId: 't1', inputIds: ['in_1'] } });
    // Its open is queued behind the startTurn it adopts (commands of a binding go in `n` order).
    expect(outbox(h2).map((r) => r.op)).toEqual(['open', 'startTurn', 'open']);
    // A second open of the same session in this process adopts nothing more.
    const s3 = await rh2.open({ sessionKey: KEY, generation: 3, cwd: '/', run: RUN });
    expect(await next(s3, 50)).toBeUndefined();
    // Graceful stop: the sessions end without a command; nothing is closed on the machine.
    await rh2.detach();
    expect(outbox(h2).some((r) => r.op === 'close')).toBe(false);
  });

  it('a turn whose row is settled is not adopted (the lane settles it as before) #HX-8', async () => {
    const file = join(tmp(), 'log.db');
    const log = new FakeLog();
    const h1 = newHost({ file, log });
    await enrolled(h1.host);
    const s1 = await harness(h1).open({ sessionKey: KEY, generation: 1, cwd: '/', run: RUN });
    log.append(KEY, { ts: 1, turnId: 't1', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't1', inputIds: ['in_1'], replyRoute: null, initiator: 'host' } });
    (s1 as unknown as { prepareTurn(t: string, i: InputRecord[]): void }).prepareTurn('t1', [input('in_1')]);
    h1.db.prepare("UPDATE module_executors_outbox SET state = 'lost' WHERE op = 'startTurn'").run();
    const h2 = newHost({ file, log });
    const s2 = await harness(h2).open({ sessionKey: KEY, generation: 2, cwd: '/', run: RUN });
    expect(await next(s2, 50)).toBeUndefined();
  });

  it('revoke closes the live link (4403), refuses its token, ends the sent turn ambiguous and wakes the queues #HX-1 #HX-8 #HX-10 #IN-1', async () => {
    const h = newHost();
    const { machineId, token } = await enrolled(h.host);
    const rh = harness(h);
    const s = await rh.open({ sessionKey: KEY, generation: 1, cwd: '/', run: RUN });
    h.log.append(KEY, { ts: 1, turnId: 't1', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't1', inputIds: ['in_1'], replyRoute: null, initiator: 'host' } });
    await s.startTurn('t1', [input('in_1')], RUN);
    const link = new FakeLink(h.host, machineId);
    link.connect(hello());
    link.live = true;
    h.host.pump();
    await new Promise((r) => setTimeout(r, 0));
    expect(link.frames('cmd').map((c) => c.op)).toEqual(['open', 'startTurn']);
    h.host.answer(link, { t: 'res', cid: execCid.startTurn('t1'), ok: true, value: { state: 'accepted' } });
    const heard: string[] = [];
    rh.availabilityOf(KEY)!.on((x) => heard.push(x));

    h.host.revoke('box-a', 'owner (cli)');
    expect(link.closed).toEqual({ code: EXEC_CLOSE.revoked, reason: 'revoked' });
    expect(link.frames('bye')).toEqual([{ t: 'bye', reason: 'revoked' }]);
    expect(h.host.enroll.authenticate(`Bearer ${token}`)).toMatchObject({ ok: false, status: 403 });
    expect(h.host.machine('box-a')!.state).toBe('revoked');
    expect(h.audits.some((a) => a.what === 'revoked')).toBe(true);
    // The turn that reached the machine may have run: ambiguous, never rerun; then the stream ends.
    expect(await next(s)).toMatchObject({ body: { t: 'turn.completed', turnId: 't1', status: 'ambiguous', error: { code: 'executor_revoked', retryable: false } } });
    expect(await next(s, 50)).toBeUndefined();
    // Queues that waited for the machine go on: their open is refused, which rejects their inputs with the route.
    expect(heard).toContain('ready');
    expect(rh.availabilityOf(KEY)!.state()).toBe('ready');
    await expect(rh.open({ sessionKey: 'chat:other', generation: 1, cwd: '/', run: RUN })).rejects.toMatchObject({ code: 'machine_revoked' });
    // Its old invite links do not bring it back; a new invite does (re-join, §4.6).
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM module_executors_invites WHERE used_at IS NULL AND expires_at > ?').get(Date.now())).toEqual({ n: 0 });
  });

  it('request expiry on online and offline remote executor enqueues durable interrupt without respond(deny) or local session.close() fallback #RQ-2 #RQ-7 #HX-9', async () => {
    const { Hub, Lane, MemorySessionLog, defaultPolicy } = await import('@agents-io/session');
    const esid = `e_${'e'.repeat(26)}`;
    const invHello = () =>
      hello({
        inventory: [
          {
            name: 'fake',
            kind: 'bridge',
            version: '1.0.0',
            caps: {
              steer: 'none',
              interrupt: true,
              approvals: true,
              questions: true,
              tokenDeltas: false,
              resume: true,
              switchModelMidSession: false,
              cancelQueued: false,
              injectWithoutTurn: false,
            },
          },
        ],
      });

    // (a) Online executor: request expires -> durable interrupt sent to executor, zero respond(deny), turn settles interrupted (request_expired_parked).
    {
      const h = newHost();
      const { machineId } = await enrolled(h.host);
      const log = new MemorySessionLog();
      const hub = new Hub(log);
      const rh = new RemoteHarness({
        name: 'claude-a',
        launch: { machine: 'box-a', target: 'fake' },
        kernel: { db: h.db, events: (k, from) => log.read(k, from ?? 0) },
        log: () => {},
        openDeadlineMs: 50,
      });
      const link = new FakeLink(h.host, machineId);
      link.connect(invHello());
      link.live = true;
      h.host.becameLive(link);

      const lane = new Lane({
        sessionKey: 'chat:remote-online',
        harness: rh,
        hub,
        policy: {
          ...defaultPolicy({ owners: ['test:alice'], run: RUN }),
          resolve: async () => ({ kind: 'human', principals: ['test:alice'], routes: [] }),
        },
        requestWaitPolicy: () => ({ remindAfterMs: [], expireAfterMs: 60 }),
        parkInterruptGraceMs: 40,
      });

      await lane.command({ type: 'input', sessionKey: 'chat:remote-online', input: input('in_on'), mode: 'queue' });
      const waitUntil = async (fn: () => boolean, ms = 2000) => {
        const end = Date.now() + ms;
        while (!fn()) {
          if (Date.now() > end) throw new Error('timed out');
          await new Promise((r) => setTimeout(r, 10));
        }
      };
      await waitUntil(() => link.frames('cmd').some((c) => c.op === 'open'));
      const openCmd = link.frames('cmd').find((c) => c.op === 'open')!;
      h.host.answer(link, { t: 'res', cid: openCmd.cid, ok: true, value: { esid, nativeId: 'nat-on' } });
      await waitUntil(() => link.frames('cmd').some((c) => c.op === 'startTurn'));
      const startCmd = link.frames('cmd').find((c) => c.op === 'startTurn')!;
      const turnId = startCmd.turnId as string;
      const bid = startCmd.bid as string;
      h.host.answer(link, { t: 'res', cid: startCmd.cid, ok: true, value: { state: 'accepted' } });
      // Executor opens an approval request during the turn.
      h.host.event(link, {
        t: 'ev',
        bid,
        esid,
        gen: 1,
        x: 1,
        e: {
          ts: Date.now(),
          turnId,
          level: 'primary',
          audience: 'approval',
          durability: 'durable',
          body: {
            t: 'request.opened',
            requestId: 'r-on',
            kind: 'tool_approval',
            title: 'Run remote cmd',
            risk: { writes: true, elevated: true },
            allowedDecisions: ['allow_once', 'deny'],
            allowAlways: false,
            defaultDeny: true,
          },
        },
      });

      // Wait for durable interrupt command to reach the online executor.
      await waitUntil(() => link.frames('cmd').some((c) => c.op === 'interrupt'));
      expect(link.frames('cmd').some((c) => c.op === 'respond')).toBe(false);
      expect(link.frames('cmd').some((c) => c.op === 'close')).toBe(false);

      // Executor completes turn as interrupted.
      h.host.event(link, {
        t: 'ev',
        bid,
        esid,
        gen: 1,
        x: 2,
        e: {
          ts: Date.now(),
          turnId,
          level: 'primary',
          audience: 'status',
          durability: 'durable',
          body: { t: 'turn.completed', turnId, status: 'interrupted' },
        },
      });
      await waitUntil(() => log.read('chat:remote-online', 0).some((e) => e.body.t === 'turn.completed'));
      expect(log.read('chat:remote-online', 0).find((e) => e.body.t === 'turn.completed')?.body).toMatchObject({
        status: 'interrupted',
        error: { code: 'request_expired_parked', retryable: false },
      });
      await lane.close();
    }

    // (b) Offline executor: request expires while link is down -> durable interrupt queued in outbox,
    //     NO local session.close() fallback past parkInterruptGraceMs, settles cleanly when executor reconnects.
    {
      const h = newHost();
      const { machineId } = await enrolled(h.host);
      const log = new MemorySessionLog();
      const hub = new Hub(log);
      const rh = new RemoteHarness({
        name: 'claude-a',
        launch: { machine: 'box-a', target: 'fake' },
        kernel: { db: h.db, events: (k, from) => log.read(k, from ?? 0) },
        log: () => {},
        openDeadlineMs: 50,
      });
      const link1 = new FakeLink(h.host, machineId);
      link1.connect(invHello());
      link1.live = true;
      h.host.becameLive(link1);

      const lane = new Lane({
        sessionKey: 'chat:remote-offline',
        harness: rh,
        hub,
        policy: {
          ...defaultPolicy({ owners: ['test:alice'], run: RUN }),
          resolve: async () => ({ kind: 'human', principals: ['test:alice'], routes: [] }),
        },
        requestWaitPolicy: () => ({ remindAfterMs: [], expireAfterMs: 60 }),
        parkInterruptGraceMs: 40,
      });

      await lane.command({ type: 'input', sessionKey: 'chat:remote-offline', input: input('in_off'), mode: 'queue' });
      const waitUntil = async (fn: () => boolean, ms = 2000) => {
        const end = Date.now() + ms;
        while (!fn()) {
          if (Date.now() > end) throw new Error('timed out');
          await new Promise((r) => setTimeout(r, 10));
        }
      };
      await waitUntil(() => link1.frames('cmd').some((c) => c.op === 'open'));
      const openCmd = link1.frames('cmd').find((c) => c.op === 'open')!;
      h.host.answer(link1, { t: 'res', cid: openCmd.cid, ok: true, value: { esid, nativeId: 'nat-off' } });
      await waitUntil(() => link1.frames('cmd').some((c) => c.op === 'startTurn'));
      const startCmd = link1.frames('cmd').find((c) => c.op === 'startTurn')!;
      const turnId = startCmd.turnId as string;
      const bid = startCmd.bid as string;
      h.host.answer(link1, { t: 'res', cid: startCmd.cid, ok: true, value: { state: 'accepted' } });
      h.host.event(link1, {
        t: 'ev',
        bid,
        esid,
        gen: 1,
        x: 1,
        e: {
          ts: Date.now(),
          turnId,
          level: 'primary',
          audience: 'approval',
          durability: 'durable',
          body: {
            t: 'request.opened',
            requestId: 'r-off',
            kind: 'tool_approval',
            title: 'Run offline cmd',
            risk: { writes: true, elevated: true },
            allowedDecisions: ['allow_once', 'deny'],
            allowAlways: false,
            defaultDeny: true,
          },
        },
      });
      await waitUntil(() => log.read('chat:remote-offline', 0).some((e) => e.body.t === 'request.opened'));

      // Executor goes offline before expiry!
      link1.close(1001, 'offline');
      // Wait past expireAfterMs (60ms) + parkInterruptGraceMs (40ms) + margin.
      await waitUntil(() => log.read('chat:remote-offline', 0).some((e) => e.body.t === 'request.resolved'));
      await new Promise((r) => setTimeout(r, 90));

      // Outbox has durable `interrupt` queued, ZERO `respond` and ZERO `close`, and NO synthetic local turn.completed!
      const ops = outbox(h).map((r) => r.op);
      expect(ops).toContain('interrupt');
      expect(ops).not.toContain('respond');
      expect(ops).not.toContain('close');
      expect(log.read('chat:remote-offline', 0).some((e) => e.body.t === 'turn.completed')).toBe(false);

      // Reconnect: executor reports the live binding in hello, receives the queued interrupt, and completes the turn cleanly.
      const link2 = new FakeLink(h.host, machineId);
      const res2 = link2.connect(
        hello({
          ...invHello(),
          syncN: 1,
          bindings: [{ bid, esid, gen: 1, lastX: 1, ackX: 1, he: 1, floorN: 0, maxN: 2, turns: [{ turnId, n: 2, state: 'running' }] }],
        }),
      );
      link2.live = true;
      h.host.becameLive(link2);
      h.host.pump();
      await waitUntil(() => link2.frames('cmd').some((c) => c.op === 'interrupt'));
      const acked = (res2?.t === 'resume' ? res2.acks?.[bid] : undefined) ?? 0;
      if (acked < 1) {
        h.host.event(link2, {
          t: 'ev',
          bid,
          esid,
          gen: 1,
          x: 1,
          e: {
            ts: Date.now(),
            turnId,
            level: 'primary',
            audience: 'approval',
            durability: 'durable',
            body: {
              t: 'request.opened',
              requestId: 'r-off',
              kind: 'tool_approval',
              title: 'Run offline cmd',
              risk: { writes: true, elevated: true },
              allowedDecisions: ['allow_once', 'deny'],
              allowAlways: false,
              defaultDeny: true,
            },
          },
        });
      }
      h.host.event(link2, {
        t: 'ev',
        bid,
        esid,
        gen: 1,
        x: 2,
        e: {
          ts: Date.now(),
          turnId,
          level: 'primary',
          audience: 'status',
          durability: 'durable',
          body: { t: 'turn.completed', turnId, status: 'interrupted' },
        },
      });
      await waitUntil(() => log.read('chat:remote-offline', 0).some((e) => e.body.t === 'turn.completed'));
      expect(log.read('chat:remote-offline', 0).find((e) => e.body.t === 'turn.completed')?.body).toMatchObject({
        status: 'interrupted',
        error: { code: 'request_expired_parked', retryable: false },
      });
      await lane.close();
    }
  });

  it('an adopted terminal runs on its machine\'s placed observe instance: each session is away or ready as its own machine is, and keeps its queue and adopts as any placed one #HX-9', async () => {
    const h = newHost();
    const { machineId: mA } = await enrolled(h.host, 'box-a', 'a'.repeat(22));
    const { machineId: mB } = await enrolled(h.host, 'box-b', 'b'.repeat(22));
    const linkA = new FakeLink(h.host, mA);
    linkA.connect(hello());
    linkA.live = true;
    h.host.becameLive(linkA);
    const keyA = observeSessionKey(mA, 'native-a');
    const keyB = observeSessionKey(mB, 'native-b');
    h.host.adoptObserved({ sessionKey: keyA, machineId: mA, harness: 'observe-claude', nativeId: 'native-a', by: 'test' });
    h.host.adoptObserved({ sessionKey: keyB, machineId: mB, harness: 'observe-claude', nativeId: 'native-b', by: 'test' });
    const k = { db: h.db, events: h.log.events, log: () => {} } as unknown as KernelContext;
    const obsA = placedAdapter(k, 'box-a', 'observe-claude', () => undefined);
    const obsB = placedAdapter(k, 'box-b', 'observe-claude', () => undefined);

    expect(obsA.adopts).toBe(true);
    expect(obsA.keepsQueue).toBe(true);
    const avA = obsA.availabilityOf(keyA)!;
    const avB = obsB.availabilityOf(keyB)!;
    expect(avA.state()).toBe('ready');
    expect(avB.state()).toBe('away');
    expect(avB.since()).toEqual(expect.any(Number));
    expect(avB.expireAfterMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(avB.awayNotice()).toBe('box-b is offline. Your message is queued and will run when it is back.');
    // One object per machine: the lane subscribes to it once.
    expect(obsB.availabilityOf(keyB)).toBe(avB);
    // Any session there is as its machine is, adopted or not.
    expect(obsA.availabilityOf(observeSessionKey(mA, 'never'))).toBe(avA);

    const heard: string[] = [];
    avB.on((x) => heard.push(x));
    const linkB = new FakeLink(h.host, mB);
    linkB.connect(hello());
    linkB.live = true;
    h.host.becameLive(linkB);
    expect(avB.state()).toBe('ready');
    linkA.close(1001, 'gone');
    expect(avA.state()).toBe('away');
    expect(avB.state()).toBe('ready');
    expect(heard).toEqual(['ready']);
  });
});
