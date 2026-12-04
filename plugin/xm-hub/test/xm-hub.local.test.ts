import { createServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { cleanups, until } from './helpers.js';
import { A, B, FakeXmHub, TOKEN, chat, done, log, settle, status, timing, types, world } from './xm-hub-helpers.js';

/*
 * The xm hub provider's connection and subscriptions as clients and the hub come and go (the
 * promises it keeps are in `xm-hub.test.ts`).
 */

describe('xm hub provider: clients and the connection come and go', () => {
  it('replayMaxEvents: a long session replays only its last durable events', async () => {
    const { w, hub } = await world({ plugin: { limits: { replayMaxEvents: 3 } } });
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'one' });
    await done(w, session);
    await until(() => w.gw.hub.snapshot(session).state === 'idle');
    await hub.ask(B, 'session.subscribe', { session });
    await until(() => hub.session(B).length === 3);
    await settle();
    expect(types(hub.session(B))).toEqual(['text.snapshot', 'turn.completed', 'session.state']);
  });

  it('a gone frame ends that client\'s subscriptions and no other\'s; session.unsubscribe ends one', async () => {
    const { w, hub } = await world();
    const session = await chat(hub);
    await hub.ask(B, 'session.subscribe', { session, fromSeq: 0 });
    expect(status(w).subscriptions).toBe(2);
    hub.gone(A);
    await until(() => status(w).subscriptions === 1);
    await hub.ask(B, 'session.input', { session, inputId: 'm-1', text: 'one' });
    await hub.got(B, 'turn.completed');
    await settle();
    expect(hub.session(A)).toEqual([]);
    expect(await hub.ask(B, 'session.unsubscribe', { session })).toEqual({});
    expect(status(w).subscriptions).toBe(0);
    const n = hub.session(B).length;
    await hub.ask(B, 'session.input', { session, inputId: 'm-2', text: 'two' });
    await done(w, session, 2);
    await settle();
    expect(hub.session(B)).toHaveLength(n);
    // Frames a provider has no use for are ignored; the connection stays.
    hub.frame('not json');
    hub.frame({ type: 'event', stream: 'sources', data: {} });
    hub.frame({ type: 'req', method: 'sessions.list' });
    expect(await hub.ask(B, 'sessions.list')).toMatchObject({ sessions: [{ id: session }] });
    expect(hub.odd).toEqual([]);
  });

  it('the hub connection drops: every subscription ends, the provider dials again and says hello, announces its sessions, and a client that subscribes again from its head misses nothing', async () => {
    const { w, hub } = await world();
    const session = await chat(hub);
    await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'one' });
    await hub.got(A, 'turn.completed');
    await until(() => hub.session(A).at(-1)?.body.state === 'idle');
    const head = hub.session(A).at(-1)!.seq;
    const seen = hub.session(A).length;
    const lists = hub.lists().length;

    hub.drop();
    await until(() => !status(w).connected);
    expect(status(w).subscriptions).toBe(0);
    await until(() => hub.hellos.length === 2 && status(w).connected);
    expect(hub.dials.filter((d) => d.upgrade)).toHaveLength(2);
    await until(() => hub.lists().length > lists);
    expect(hub.lists().at(-1)).toMatchObject([{ id: session }]);
    expect(hub.session(A)).toHaveLength(seen);

    expect(await hub.ask(A, 'session.subscribe', { session, fromSeq: head })).toEqual({ head });
    await hub.ask(A, 'session.input', { session, inputId: 'm-2', text: 'two' });
    await hub.got(A, 'turn.completed', 2);
    expect(hub.session(A).slice(seen)[0]!.body).toMatchObject({ t: 'input.admitted', inputId: 'm-2' });
    expect(hub.session(A).slice(seen).every((e) => e.seq >= head)).toBe(true);
  });

  it('a hub that is away, or that rejects the token, is logged once and retried, never fatal; a token that is not a provider\'s is said so', async () => {
    // Rejected (401 before the upgrade): the daemon runs, and connects once the hub knows the token.
    const rejected = await world({ hubToken: 'another-token-0123456789abcdef', connect: false });
    await until(() => rejected.lines.some((l) => l.includes('the hub rejected this token')));
    expect(status(rejected.w)).toMatchObject({ connected: false, subscriptions: 0 });
    expect(rejected.lines.filter((l) => l.includes('the hub rejected this token')).length).toBe(1);
    expect(rejected.lines.join('\n')).not.toContain(TOKEN);
    const c = await rejected.w.client();
    expect((await c.hello({ token: rejected.w.gw.token, name: 'probe' })).features).not.toContain('xm-hub');
    rejected.hub.setToken(TOKEN);
    await until(() => status(rejected.w).connected);

    // A client's token: the hub welcomes it as a client, which no session request ever reaches.
    const wrong = await world({ role: 'client', connect: false });
    await until(() => wrong.lines.some((l) => l.includes('as a client token, not a provider\'s')));
    expect(status(wrong.w).connected).toBe(false);

    // Nothing listens: retried quietly (one line).
    const dead = await new FakeXmHub(TOKEN).listen();
    const url = dead.url;
    await dead.close();
    const away = await world({ connect: false, plugin: { url } });
    await until(() => away.lines.some((l) => l.includes('xm hub connection lost')));
    await new Promise((r) => setTimeout(r, 150));
    expect(away.lines.filter((l) => l.includes('xm hub connection lost')).length).toBe(1);
  });

  it('the wait between dials: minMs after the first failure, then twice as long each time, never past maxMs', async () => {
    const { hub } = await world({ mode: 'refuse', connect: false, plugin: { reconnect: { minMs: 100, maxMs: 400 } } });
    const at = await until(() => (hub.dialedAt.length >= 6 ? hub.dialedAt : undefined), 8000);
    const gaps = at.slice(1, 6).map((t, i) => t - at[i]!);
    // A timer is never early by more than a few ms; a dial on this machine takes a few.
    for (const [i, least] of [100, 200, 400, 400, 400].entries()) expect(gaps[i]).toBeGreaterThanOrEqual(least - 10);
    for (const g of gaps.slice(2)) expect(g).toBeLessThan(700);
    expect(hub.hellos).toEqual([]);
  });

  it('a peer that takes the connection and never welcomes (nor answers a close) is given up after the hello wait and dialed again', async () => {
    timing({ helloMs: 100 });
    const { w, hub, lines } = await world({ mode: 'silent', connect: false });
    await until(() => hub.dialedAt.length >= 3);
    expect(lines.filter((l) => l.includes('xm hub connection lost (no welcome from the hub)'))).toHaveLength(1);
    expect(status(w)).toMatchObject({ connected: false, subscriptions: 0 });
    // A hub that is there again is found by the next dial.
    hub.mode = 'serve';
    await until(() => status(w).connected);
  });

  it('a hub that stops answering while connected (frozen, or the network gone with no close) answers no ping: the provider drops the connection, its subscriptions end, and it dials again', async () => {
    timing({ pingEveryMs: 40, pingWaitMs: 120 });
    const { w, hub, lines } = await world();
    const session = await chat(hub);
    // An answered ping keeps a healthy connection: several rounds pass with nothing lost.
    await new Promise((r) => setTimeout(r, 300));
    expect(status(w)).toMatchObject({ connected: true, subscriptions: 1 });
    expect(hub.hellos).toHaveLength(1);

    hub.freeze();
    await until(() => hub.hellos.length === 2 && status(w).connected);
    expect(lines.some((l) => l.includes('xm hub connection lost (the hub stopped answering)'))).toBe(true);
    expect(status(w).subscriptions).toBe(0);
    expect(await hub.ask(A, 'session.subscribe', { session })).toMatchObject({ head: expect.any(Number) });
  });

  it('a hub that stops reading while a subscription is sent much: past the unsent bound the connection is given up at once and dialed again, never waiting for a close the hub will not answer', async () => {
    timing({ maxBufferedBytes: 64 * 1024 });
    const { w, hub, lines } = await world({ plugin: { personTyping: true, limits: { maxTextChars: 2_000_000 } } });
    const { session } = (await hub.ask(A, 'session.create', {})) as { session: string };
    // About 16 MB of durable events: more than any socket buffer between the two takes.
    for (let i = 1; i <= 8; i++) {
      await hub.ask(A, 'session.input', { session, inputId: `m-${i}`, text: 'x'.repeat(1_000_000) });
      await done(w, session, i);
    }
    hub.freeze();
    void hub.req(B, 'session.subscribe', { session, fromSeq: 0 });
    await until(() => lines.some((l) => l.includes('the hub is not taking frames')), 8000);
    await until(() => hub.hellos.length === 2 && status(w).connected);
    expect(lines.some((l) => l.includes('xm hub connection lost (the hub stopped reading)'))).toBe(true);
    expect(status(w).subscriptions).toBe(0);
  });

  it('an address that takes the connection and never answers the dial is given up after the dial wait and dialed again; the daemon stops at once while a dial waits', async () => {
    const taken: Socket[] = [];
    const hole = createServer((s) => void taken.push(s));
    await new Promise<void>((r) => hole.listen(0, '127.0.0.1', r));
    cleanups.push(() => {
      for (const s of taken) s.destroy();
      return new Promise<void>((r) => hole.close(() => r()));
    });
    timing({ dialMs: 150 });
    const { w, lines } = await world({ connect: false, plugin: { url: `http://127.0.0.1:${(hole.address() as AddressInfo).port}` } });
    await until(() => lines.some((l) => l.includes('xm hub connection lost (the hub did not answer)')));
    // Dialed again after the wait, and given up again: said once.
    const n = taken.length;
    await until(() => taken.length >= n + 2);
    expect(lines.filter((l) => l.includes('xm hub connection lost'))).toHaveLength(1);
    // The next dial would wait 20 s for an answer: the stop does not.
    timing({ dialMs: 20_000 });
    const m = taken.length;
    await until(() => taken.length > m);
    const t0 = Date.now();
    await w.stop();
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('an event larger than one frame of the hub (the size counted in bytes, not characters) goes out shortened under its own seq, never skipped: the connection stays, and the rest of the turn still comes', async () => {
    const { w, hub, lines } = await world();
    const local = await w.client();
    await local.input('S1', 'short');
    await done(w, 'S1');
    await hub.ask(A, 'session.subscribe', { session: 'S1' });
    // 1.5 million characters of three bytes each, written in the session by its owner: under the hub's limit as characters, over it as bytes.
    await local.input('S1', '\u4e2d'.repeat(1_500_000));
    await done(w, 'S1', 2);
    await until(() => hub.session(A).filter((e) => e.body.t === 'turn.completed').length === 2);
    expect(lines.some((l) => l.includes('over the hub\'s frame limit; not sent'))).toBe(true);
    // The message is there, its text cut short, at the seq the log has it: the client's chat and head stay the log's.
    const inputs = hub.session(A).filter((e) => e.body.t === 'input.admitted');
    expect(inputs).toHaveLength(2);
    const big = inputs[1]!.body.input as { content: { text: string }[] };
    expect(big.content[0]!.text.endsWith('…[truncated]')).toBe(true);
    expect(big.content[0]!.text.length).toBeLessThan(300_000);
    expect(inputs[1]!.seq).toBe(log(w, 'S1').findLast((e) => e.body.t === 'input.admitted')!.seq);
    expect(String(hub.session(A).findLast((e) => e.body.t === 'text.snapshot')!.body.text)).toMatch(/^echo: \u4e2d+…\[truncated\]$/);
    // The stand-in hub closes a connection that sends more than 4 MiB, as the hub does: it did not.
    expect(hub.hellos).toHaveLength(1);
    expect(status(w).connected).toBe(true);
  });
});
