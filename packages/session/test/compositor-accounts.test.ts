import { afterEach, describe, expect, it } from 'vitest';
import { FakeChannel, defaultChannelCaps } from '@agents-io/testkit';
import { Compositor, Hub, MemoryOutboxStore, MemorySessionLog, Outbox, type InFlightDelivery } from '../src/index.js';
import { bodies, until } from './helpers.js';

/*
 * Several accounts of one channel id (two Lark bots, decision 8): each account's
 * compositor renders only routes of its account, for new turns and for a turn an
 * earlier process left open (restore).
 */

const SESSION = 'lark-bot:b:c1';
const R = { channel: 'lark-bot', account: 'b', conversationId: 'c1' };
const ev = { level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const, turnId: 't1' };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function rig(log: MemorySessionLog, chans: Record<string, FakeChannel>, account: (name: string) => string | undefined = (n) => n) {
  const hub = new Hub(log);
  const outbox = new Outbox({ hub, sleep: async () => {} });
  const comps = Object.entries(chans).map(([name, adapter]) => {
    const acc = account(name);
    const c = new Compositor({ hub, sessionKey: SESSION, adapter, outbox, throttleMs: 1, ...(acc !== undefined ? { account: acc } : {}) });
    c.start();
    cleanups.push(() => c.stop());
    return c;
  });
  const append = (body: Parameters<Hub['append']>[1]['body']) => hub.append(SESSION, { ts: Date.now(), ...ev, body });
  return { hub, comps, append };
}

describe('compositor accounts', () => {
  it('a route of account b is rendered by b only #DL-3 #DL-4', async () => {
    const a = new FakeChannel('lark-bot', defaultChannelCaps);
    const b = new FakeChannel('lark-bot', defaultChannelCaps);
    const w = rig(new MemorySessionLog(), { a, b });
    w.append({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: R });
    w.append({ t: 'turn.completed', turnId: 't1', status: 'completed' });
    await until(() => !!b.sent[0]?.finalized);
    expect(a.sent).toEqual([]);
    expect(b.sent).toHaveLength(1);
  });

  it('without account every compositor of the channel id claims the route (unchanged behaviour) #DL-4', async () => {
    const a = new FakeChannel('lark-bot', defaultChannelCaps);
    const w = rig(new MemorySessionLog(), { a }, () => undefined);
    w.append({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: R });
    await until(() => a.sent.length === 1);
  });

  it('restore: only the route\'s account picks up the open turn and finalizes its card #DL-4 #RS-1', async () => {
    const log = new MemorySessionLog();
    const b = new FakeChannel('lark-bot', defaultChannelCaps);
    const first = rig(log, { b });
    first.append({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: R });
    await until(() => bodies(log.read(SESSION, 0), 'render.anchor').length === 1);
    for (const c of first.comps) await c.stop(); // the process goes away mid-turn

    const a = new FakeChannel('lark-bot', defaultChannelCaps);
    const touched: string[] = [];
    a.edit = async () => void touched.push('edit');
    a.finalize = async () => void touched.push('finalize');
    const second = rig(log, { a, b });
    second.append({ t: 'turn.completed', turnId: 't1', status: 'ambiguous', error: { code: 'host_restarted', retryable: false } });
    await until(() => !!b.sent[0]?.finalized);
    expect(b.sent).toHaveLength(1);
    expect(a.sent).toEqual([]);
    expect(touched).toEqual([]);
  });

  it('restore falls back to outbox.get(:open) when render.anchor was not written before crash, finalizing in place with preview/edit metadata #DL-1 #DL-2', async () => {
    const log = new MemorySessionLog();
    const store = new MemoryOutboxStore();
    const dedupCaps = { ...defaultChannelCaps, outboundDedup: { windowMs: 45 * 60_000 } };

    // Simulate crash during `:open` send: turn.started is logged, :open is in-flight, render.anchor is absent.
    const hub1 = new Hub(log);
    hub1.append(SESSION, { ts: Date.now(), ...ev, body: { t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: R } });
    const base = `${SESSION}:t1:${R.channel}:${R.account}:${R.conversationId}`;
    store.begin({
      operationId: `${base}:open`,
      sessionKey: SESSION,
      turnId: 't1',
      route: R,
      kind: 'reply',
      msg: { text: 'Working…' },
      as: `session:${SESSION}`,
      preview: 'Working…',
      attempts: 1,
      startedAt: Date.now(),
    });
    expect(bodies(log.read(SESSION, 0), 'render.anchor')).toEqual([]);

    // Restart: recoverAsync replays `:open`, settling delivered with providerMessageId 'm1'.
    const hub2 = new Hub(log);
    const b = new FakeChannel('lark-bot', dedupCaps);
    const capturedInFlight: InFlightDelivery[] = [];
    const origBegin = store.begin.bind(store);
    store.begin = (rec) => {
      capturedInFlight.push(rec);
      origBegin(rec);
    };
    const outbox2 = new Outbox({ hub: hub2, store, sleep: async () => {} });
    const recovered = await outbox2.recoverAsync({
      resolveChannel: (rt) => (rt.channel === 'lark-bot' && rt.account === 'b' ? b : undefined),
    });
    expect(recovered).toMatchObject([{ operationId: `${base}:open`, status: 'delivered', providerMessageId: 'm1' }]);
    expect(b.sent).toHaveLength(1);

    // Compositor.restore() adopts 'm1' via outbox.get(`${base}:open`) even without render.anchor.
    const comp = new Compositor({ hub: hub2, sessionKey: SESSION, adapter: b, outbox: outbox2, account: 'b', throttleMs: 1 });
    comp.start();
    cleanups.push(() => comp.stop());

    hub2.append(SESSION, { ts: Date.now(), ...ev, body: { t: 'text.snapshot', text: 'Final answer token=sk-secret-1234567890abcdef', final: true }, audience: 'answer' });
    hub2.append(SESSION, { ts: Date.now(), ...ev, body: { t: 'turn.completed', turnId: 't1', status: 'completed' } });
    await until(() => !!b.sent[0]?.finalized);

    // Finalized in place: still only 1 platform message sent (no duplicate `:final` send).
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]!.finalized).toBe(true);
    expect(b.sent[0]!.edits.at(-1)?.text).toContain('Final answer');
    const finalMark = capturedInFlight.find((x) => x.operationId === `${base}:final`);
    expect(finalMark?.edit).toEqual({ providerMessageId: 'm1', kind: 'finalize' });
    expect(finalMark?.preview).toBeDefined();
    expect(finalMark!.preview).not.toContain('sk-secret-1234567890abcdef');
  });
});
