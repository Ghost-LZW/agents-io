import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXEC_CLOSE, execCid, type HarnessEvent, type HarnessSession, type InputRecord } from '@agents-io/protocol';
import { AWAY_GRACE_LINK_MS, AWAY_GRACE_START_MS } from '../src/host.js';
import { RemoteHarness } from '../src/session.js';
import { enrolled, FakeLink, FakeLog, hello, newHost, tmp } from './helpers.js';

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
    const av = rh.availability!;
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
    expect(other.availability!.state()).toBe('ready');
  });

  it('tells a sender only after the machine had its chance to dial again, and never while the host stops #HX-9', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const av = harness(h).availability!;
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
    expect(rh.availability!.state()).toBe('ready');
    expect(rh.availability!.since()).toBeUndefined();
    await expect(rh.open({ sessionKey: KEY, generation: 1, cwd: '/', run: RUN })).rejects.toThrow(/does not serve executors/);
  });

  it('after a host restart adopts the turn the log shows running there (once), before anything the machine replays #HX-8 #HX-9', async () => {
    const file = join(tmp(), 'log.db');
    const log = new FakeLog();
    const h1 = newHost({ file, log });
    await enrolled(h1.host);
    const s1 = await harness(h1).open({ sessionKey: KEY, generation: 1, cwd: '/', run: RUN });
    // The lane's durable dispatch: turn.started in the log with the outbox row; then the host stops.
    log.append(KEY, { ts: 1, turnId: 't1', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't1', inputIds: ['in_1'], replyRoute: null, initiator: 'host' } });
    (s1 as unknown as { prepareTurn(t: string, i: InputRecord[]): void }).prepareTurn('t1', [input('in_1')]);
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
    rh.availability!.on((x) => heard.push(x));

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
    expect(rh.availability!.state()).toBe('ready');
    await expect(rh.open({ sessionKey: 'chat:other', generation: 1, cwd: '/', run: RUN })).rejects.toMatchObject({ code: 'machine_revoked' });
    // Its old invite links do not bring it back; a new invite does (re-join, §4.6).
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM module_executors_invites WHERE used_at IS NULL AND expires_at > ?').get(Date.now())).toEqual({ n: 0 });
  });
});
