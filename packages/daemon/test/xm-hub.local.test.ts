import { describe, expect, it } from 'vitest';
import { until } from './helpers.js';
import { A, B, FakeXmHub, TOKEN, chat, done, settle, status, types, world } from './xm-hub-helpers.js';

/*
 * The xm hub provider's connection and subscriptions as clients and the hub come and go (the
 * promises it keeps are in `xm-hub.test.ts`).
 */

describe('xm hub provider: clients and the connection come and go', () => {
  it('replayMaxEvents: a long session replays only its last durable events', async () => {
    const { w, hub } = await world({ xmHub: { limits: { replayMaxEvents: 3 } } });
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

  it('the hub connection drops: every subscription ends, the provider dials again (waiting longer each time) and says hello, announces its sessions, and a client that subscribes again from its head misses nothing', async () => {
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

  it('a hub that is away, or that rejects the token, is logged once and retried, never fatal; a token that is not a provider\'s is said so; the daemon stops cleanly while dialing', async () => {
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

    // Nothing listens: retried quietly (one line), and the stop does not wait for a dial.
    const dead = await new FakeXmHub(TOKEN).listen();
    const url = dead.url;
    await dead.close();
    const away = await world({ connect: false, xmHub: { url } });
    await until(() => away.lines.some((l) => l.includes('xm hub connection lost')));
    await new Promise((r) => setTimeout(r, 150));
    expect(away.lines.filter((l) => l.includes('xm hub connection lost')).length).toBe(1);
    const t0 = Date.now();
    await away.w.stop();
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
