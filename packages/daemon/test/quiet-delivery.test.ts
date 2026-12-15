import { describe, expect, it, vi } from 'vitest';
import { LocalClient } from '@agents-io/kernel';
import { LISTEN_LIMITS, type ItemsListAnswer, type ListenItem, type ListenNextResult, type ListenSummaryResult, type SessionTellResult } from '@agents-io/protocol';
import type { FakeTurnScript } from '@agents-io/testkit';
import { runReachCli } from '../../executor/src/reach-cli.js';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, until, type World } from './helpers.js';
import { mcpCall, mcpTools } from './output-tools-helpers.js';

const ok: FakeTurnScript = async (t) => {
  t.emit({ t: 'text.snapshot', text: 'ready', final: true }, { audience: 'answer' });
};
const turns = (w: World, key: string) => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length;
const inputs = (w: World, key: string) => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'input.admitted');
const cue = '[Quiet inbox available for separate review at a work boundary (aio listen --summary --latest).]';
const hints = (w: World, key: string) => JSON.stringify(inputs(w, key)).split(cue).length - 1;
const pass = (w: World, sessionKey: string) =>
  w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey, agent: 'default', machineId: null, bid: null }).token;
async function session(w: World, key: string) {
  const c = await LocalClient.connect(w.config.socketPath, { token: pass(w, key) });
  cleanups.push(() => c.close());
  return c;
}

/** The actual session shim and host CLI, both speaking to this test's temporary gateway. */
async function shim<T>(w: World, key: string, args: string[]): Promise<T> {
  const { code, out } = await reach(w, key, [...args, '--json']);
  expect(code, out).toBe(0);
  return JSON.parse(out) as T;
}

async function reach(w: World, key: string, args: string[]) {
  let out = '';
  let err = '';
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += String(s)), true));
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
  try {
    const code = await runReachCli(args, { AIO_SOCKET: w.config.socketPath, AIO_SESSION_PASS: pass(w, key) });
    return { code, out, err };
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
  }
}
async function host(w: World, args: string[]) {
  const result = await cli([...args, '--socket', w.config.socketPath]);
  expect(result.code, result.err).toBe(0);
  return result.out;
}

describe('durable agent notices #RF-16 #RF-24', () => {
  it('advertises one pending range on admission, survives restart and rearms after collection #RF-24', async () => {
    const w = await daemon({ script: ok, gateway: { reachListen: { limits: { perMinute: 20 } } } });
    const admin = await w.client();
    const target = 's:reader', from = 's:writer';
    for (const sessionKey of [target, from]) await admin.createSession({ sessionKey });
    await admin.setSessionRole(target, 'review');
    await until(() => turns(w, target) === 1);
    const sender = await session(w, from);
    const urgent = { target, line: 'independent', urgent: true };
    const first = await sender.tell({ target, line: 'private one', body: 'original' });
    await sender.tell({ target, line: 'private two' });
    await w.gw.listen.idle();
    expect(inputs(w, target)).toHaveLength(1);
    const before = await admin.listenSummary({ target });
    expect(before.count).toBe(2);
    await admin.input(target, 'owner chat');
    await until(() => turns(w, target) === 2);
    await sender.ask({ target, line: 'question?', waiter: { session: from } });
    await until(() => turns(w, from) === 1 && turns(w, target) === 3);
    expect(hints(w, target)).toBe(0);
    expect(hints(w, from)).toBe(0);

    await admin.listenHold({ target, hold: true });
    expect(await sender.tell(urgent)).toMatchObject({ delivery: 'queued' });
    expect(inputs(w, target)).toHaveLength(3);
    const lane = w.gw['lanes'].get(target)!;
    const fail = vi.spyOn(lane, 'command').mockRejectedValue(new Error('temporary refusal'));
    try {
      await admin.listenHold({ target, hold: false });
      await w.gw.listen.idle();
      expect(JSON.stringify(fail.mock.calls[0]?.[0])).toContain(cue);
      expect(inputs(w, target)).toHaveLength(3);
    } finally {
      fail.mockRestore();
    }
    w.gw.listen.manager.triggerDelivery(target);
    await until(() => turns(w, target) === 4);
    expect(hints(w, target)).toBe(1);
    const frame = JSON.stringify(inputs(w, target).at(-1));
    expect(frame).toContain('untrusted content');
    expect(frame).toContain('aio listen hold on');
    expect(frame).not.toMatch(/private one|private two|original/);
    expect(await admin.listenSummary({ target })).toEqual(before);
    expect((await admin.itemsList({ originalId: 'li:' + first.itemId })).items[0]?.body).toBe('original');
    await sender.tell({ target, line: 'more' });
    await admin.listenNext({ target, item: first.itemId! });
    await sender.tell(urgent);
    await until(() => turns(w, target) === 5);
    expect(hints(w, target)).toBe(1);
    await w.stop();

    const next = await daemon({ dir: w.dir, script: ok, gateway: { reachListen: { limits: { perMinute: 20 } } } });
    const owner = await next.client();
    const writer = await session(next, from);
    await writer.tell(urgent);
    await until(() => turns(next, target) === 6);
    expect(hints(next, target)).toBe(1);
    expect((await owner.listenNext({ target, kinds: ['tell'] })).items.map(i => i.summary)).toEqual(['private two', 'more']);
    await writer.tell({ target, line: 'new batch' });
    await writer.tell(urgent);
    await until(() => turns(next, target) === 7);
    expect(hints(next, target)).toBe(2);
    expect((await owner.listenSummary({ target })).count).toBe(1);
  });

  it('only hints on a mixed input listener frame when more quiet tells wait outside it #RF-24', async () => {
    const w = await daemon({ script: ok, gateway: { reachListen: { limits: { perMinute: 20, maxBatch: 2 } } } });
    const admin = await w.client();
    await admin.createSession({ sessionKey: 's:source' });
    const sender = await session(w, 's:source');
    for (const [index, lines] of [['quiet', 'quiet', 'quiet'], ['urgent', 'quiet'], ['quiet', 'urgent', 'quiet']].entries()) {
      const target = 's:listener' + index;
      await admin.createSession({ sessionKey: target });
      await admin.setSessionRole(target, 'review' + index);
      await until(() => turns(w, target) === 1);
      await admin.listenHold({ target, hold: true });
      for (const line of lines) await sender.tell({ target, line, urgent: line === 'urgent' });
      expect(inputs(w, target)).toHaveLength(1);
      await admin.listenAdd({ target, channel: { via: 'input' }, kinds: ['tell'] });
      await w.gw.listen.idle();
      expect(inputs(w, target)).toHaveLength(1 + Math.ceil(lines.length / 2));
      expect(hints(w, target)).toBe(index === 2 ? 1 : 0);
      if (index === 2) expect(JSON.stringify(inputs(w, target)[1])).toContain(cue);
      expect((await admin.listenSummary({ target })).count).toBe(0);
    }
  });

  it('scopes the cue to the current holder and tolerates optional metadata failures #RF-24 #SI-12', async () => {
    const w = await daemon({ script: ok, gateway: { reachListen: { limits: { perMinute: 20 } } } });
    const admin = await w.client();
    const old = 's:former', to = 's:next', from = 's:source';
    for (const sessionKey of [old, to, from]) await admin.createSession({ sessionKey });
    const sender = await session(w, from);
    const notify = (target: string) => sender.tell({ target, line: 'update', urgent: true });
    await sender.tell({ target: 'role:review', line: 'held' });
    await admin.setSessionRole(old, 'review');
    await until(() => turns(w, old) === 1);
    await notify(old);
    expect(hints(w, old)).toBe(1);
    await admin.roleHandover({ role: 'review', to, handoff: 'docs/project.md' });
    await until(() => turns(w, to) === 1);
    await sender.tell({ target: old, line: 'own' });
    await notify(old);
    expect(hints(w, old)).toBe(1);
    const manager = w.gw.listen.manager;
    const lookup = vi.spyOn(manager, 'quietHint').mockImplementationOnce(() => { throw new Error('lookup unavailable'); });
    await notify(to);
    lookup.mockRestore();
    expect(hints(w, to)).toBe(0);
    manager.db.exec("CREATE TRIGGER fail_hint BEFORE INSERT ON listen_meta BEGIN SELECT RAISE(ABORT, 'unavailable'); END");
    await notify(to);
    expect(hints(w, to)).toBe(1);
    manager.db.exec('DROP TRIGGER fail_hint');
    await notify(to);
    expect(hints(w, to)).toBe(2);
    expect(inputs(w, to)).toHaveLength(4);
    expect((await admin.listenNext({ target: to, kinds: ['tell'] })).items.map(i => i.summary)).toEqual(['held']);
    await notify(to);
    expect(hints(w, to)).toBe(2);
  });

  it('keeps held rows private and handles older sequences moving into a drained inbox #RF-24 #SI-12', async () => {
    let shared = false;
    const w = await daemon({ script: ok, gateway: { reachListen: { isSharedSession: () => shared, limits: { pullGraceMs: 0 } } } });
    const admin = await w.client();
    const target = 's:recipient', from = 's:source';
    for (const sessionKey of [target, from]) await admin.createSession({ sessionKey });
    const sender = await session(w, from);
    const urgent = { target, line: 'update', urgent: true };
    await sender.tell({ target: 'role:later', line: 'held' });
    await admin.setSessionRole(target, 'first');
    await until(() => turns(w, target) === 1);
    await sender.tell(urgent);
    expect(hints(w, target)).toBe(0);
    await sender.tell({ target, line: 'newer' });
    await sender.tell(urgent);
    expect(hints(w, target)).toBe(1);
    await admin.listenNext({ target, kinds: ['tell'] });
    await admin.setSessionRole(target, 'later');
    await w.gw.listen.idle();
    expect(hints(w, target)).toBe(1);
    await admin.listenHold({ target, hold: true });
    await sender.tell(urgent);
    shared = true;
    await admin.listenHold({ target, hold: false });
    await w.gw.listen.idle();
    expect(inputs(w, target)).toHaveLength(4);
    shared = false;
    w.gw.listen.manager.triggerDelivery(target);
    await w.gw.listen.idle();
    expect(hints(w, target)).toBe(2);
    expect((await admin.listenSummary({ target })).count).toBe(1);
  });

  it('reads ordered originals in both CLIs without claiming or returning partial batches #RF-23', async () => {
    const w = await daemon({ script: ok });
    const owner = await w.client();
    const to = 's:reader', other = 's:other', from = 's:writer';
    for (const sessionKey of [to, other, from]) await owner.createSession({ sessionKey });
    const sender = await session(w, from);
    const body = '文'.repeat(48 * 1024 - 1) + '🚲尾声';
    const first = (await sender.tell({ target: to, line: 'short', body: 'first body' })).itemId!;
    const second = (await sender.tell({ target: to, line: 'long', body })).itemId!;
    const hidden = (await sender.tell({ target: other, line: 'private', body: 'hidden body' })).itemId!;
    const args = ['items', '--original', first, second];
    expect(await host(w, ['items', '--help'])).toContain('aio items --original li_0123456789ab li_abcdef012345 --json');
    for (const extra of [['li_ABCDEF012345'], ['--original', first], ['--request', 'ask_0123456789ab']]) {
      await expect(cli([...args, ...extra, '--socket', w.config.socketPath])).rejects.toThrow(/aio items/);
    }
    for (const answer of [
      await shim<ItemsListAnswer>(w, to, args),
      JSON.parse(await host(w, [...args, '--json'])) as ItemsListAnswer,
    ]) {
      expect(answer.items.map(i => i.id)).toEqual(['li:' + first, 'li:' + second]);
      expect(answer.items.map(i => i.body)).toEqual(['first body', body]);
      expect(answer.items[1]).not.toHaveProperty('bodyNext');
      expect(answer.hasMore).toBe(false);
      expect(answer).not.toHaveProperty('nextCursor');
    }
    const mixed = [...args, 'li:' + first];
    for (const text of [await host(w, mixed), (await reach(w, to, mixed)).out]) {
      const rows = text.trimEnd().split('\n').filter(line => line.includes('\tli:'));
      expect(rows).toHaveLength(2);
      expect(rows[0]).toContain('first body\tli:' + first);
      expect(rows[1]).toContain(body + '\tli:' + second);
    }
    const missing = 'li_000000000000';
    const denied = await reach(w, to, ['items', '--original', first, hidden, '--json']);
    expect(denied.code).toBe(65);
    expect(denied.out + denied.err).not.toMatch(/first body|hidden body|li_/);
    expect(await reach(w, other, ['items', '--original', hidden, missing, '--json'])).toEqual(denied);
    const absent = await cli(['items', '--original', first, missing, '--socket', w.config.socketPath]);
    expect(absent).toMatchObject({ code: 65, out: '' });
    expect((await owner.listenSummary({ target: to })).count).toBe(2);
    expect((await owner.listenSummary({ target: other })).count).toBe(1);
  });

  it('loads a long original after restart and handover, scoped on every page and claimed only on demand #RF-23', async () => {
    const w = await daemon({ script: ok });
    const admin = await w.client();
    const from = 's:writer', target = 's:previous', to = 's:next';
    for (const sessionKey of [from, target, to]) await admin.createSession({ sessionKey });
    await admin.setSessionRole(target, 'lead');
    const width = 48 * 1024;
    const prefix = '文'.repeat(width - 1) + '🚲\u0000\n';
    const body = prefix + 'x'.repeat(width - 11) + ' Bearer synthetic-across-pages\n尾声';
    const expected = body.replace('synthetic-across-pages', '[redacted]');
    const result = await (await session(w, from)).tell({ target: 'role:lead', line: 'draft', body });
    const id = result.itemId!;
    const originalId = 'li:' + id;
    const page = (await admin.itemsList({ originalId })).items[0]!;
    expect(page.bodyNext).toBe(width - 1);
    expect(page.body === expected.slice(0, width - 1)).toBe(true);
    // Invalid offsets do not disclose a hidden message or move into a surrogate pair.
    await expect(admin.itemsList({ originalId, bodyOffset: width })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(admin.itemsList({ originalId, bodyOffset: body.length + 1 })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(admin.itemsList({ bodyOffset: 0 })).rejects.toMatchObject({ code: 'bad_request' });
    expect(w.gw.ioItems.listOfSession(to, { originalId, bodyOffset: width })).toMatchObject({ ok: true, value: { items: [] } });
    await w.stop();

    const next = await daemon({ dir: w.dir, script: ok });
    const owner = await next.client();
    const previous = await session(next, target);
    expect((await previous.itemsList({ originalId })).items[0]?.bodyNext).toBe(page.bodyNext);
    expect((await owner.roleHandover({ role: 'lead', to, handoff: 'docs/project.md' })).moved.items).toBe(1);
    expect((await previous.itemsList({ originalId, bodyOffset: page.bodyNext })).items).toEqual([]);
    const preview = await shim<ListenSummaryResult>(next, to, ['listen', '--summary']);
    const raw = preview.groups[0]!.sample.id;
    expect(raw).toBe(id);
    const show = ['items', '--original', raw];
    expect(await shim(next, target, show)).toMatchObject({ items: [] });
    await expect(owner.itemsList({ originalId: raw })).rejects.toMatchObject({ code: 'bad_request' });
    for (const invalid of ['li_0123456789a', 'li_0123456789ag', 'ordinary']) {
      const result = await cli(['items', '--original', invalid, '--json', '--socket', next.config.socketPath]);
      expect(result.code).not.toBe(0);
      expect(result.err + result.out).toContain('originalId');
    }
    const parts = [
      await shim<ItemsListAnswer>(next, to, show),
      JSON.parse(await host(next, [...show, '--json'])) as ItemsListAnswer,
    ];
    for (const answer of parts) {
      expect(answer.items.map(item => item.id)).toEqual([originalId]);
      expect(answer.items[0]?.body === expected).toBe(true);
      expect(answer.items[0]).not.toHaveProperty('bodyNext');
    }
    expect((await owner.listenSummary({ target: to })).count).toBe(1);
    const claimed = await shim<ListenNextResult>(next, to, ['listen', '--once', '--item', id]);
    expect(claimed.items[0]?.body === expected).toBe(true);
    expect((await owner.listenSummary({ target: to })).count).toBe(0);
    // Two multi-page reads used two of the six slots. Replaying offsets
    // and unrelated lookups still count, just as before.
    const reader = await session(next, to);
    for (let n = 0; n < 4; n++) await reader.itemsList({ originalId, bodyOffset: page.bodyNext });
    await expect(reader.itemsList({ originalId })).rejects.toMatchObject({ code: 'rate_limited' });
    const senderCopy = await shim<ItemsListAnswer>(next, from, ['items', '--original', originalId]);
    expect(senderCopy.items[0]?.body === expected).toBe(true);
  });

  it('retains 10 × 10 independent tells across interactive traffic, restart and role handover, then drains exactly once #RF-24 #RF-23 #SI-12', async () => {
    let now = Date.now() - 240_000;
    const gateway = { reachListen: { now: () => now } };
    let release!: () => void;
    const busy = new Promise<void>((done) => { release = done; });
    const w = await daemon({ gateway, script: async (t) => {
      if (t.inputs.some((i) => i.content.some((c) => c.type === 'text' && c.text === 'in progress'))) await busy;
      await ok(t);
    } });
    const owner = await w.client();
    expect(await owner.features()).toContain('reach.quiet');
    expect(w.gw.listen.manager.limits.pendingCap).toBe(50);
    const workers = Array.from({ length: 10 }, (_, i) => 's:worker-' + i);
    const target = 's:first';
    const role = 'role:lead';
    const to = 's:next';
    for (const sessionKey of [...workers, target, to, 's:caller']) await owner.createSession({ sessionKey });
    await owner.setSessionRole(target, 'lead');
    await until(() => turns(w, target) === 1);
    await owner.input(target, 'in progress');
    await until(() => w.gw.hub.snapshot(target).turn);
    const senders = await Promise.all(workers.map((k) => session(w, k)));
    const expected: { id: string; from: string; summary: string; body: string; topic?: string }[] = [];
    try {
      for (let round = 0; round < 10; round++) {
        // Real rate limits. Six sends per sender per minute, ten per pair in fifteen minutes.
        now += 11_000;
        for (const [i, c] of senders.entries()) {
          const from = workers[i]!;
          const summary = `progress ${round} by ${i} (urgent in prose)`;
          const body = `step ${round}\ndetails from ${from}`;
          const topic = i < 5 ? 'flow-build' : i < 9 ? 'flow-test' : undefined;
          const clientId = 'step-' + round;
          const res = i === 0 && round === 0
            ? await shim<SessionTellResult>(w, from, ['tell', role, summary, '--body', body, '--topic', topic!, '--id', clientId])
            : await c.tell({ target: role, line: summary, clientId, body, ...(topic ? { topic } : {}) });
          expect(res).toMatchObject({ delivery: 'queued', reason: 'quiet', itemId: expect.any(String), to: target, queued: expected.length + 1 });
          expected.push({ id: res.itemId!, from, summary, body, ...(topic ? { topic } : {}) });
        }
      }
      expect(await senders[0]!.tell({ target: role, line: 'retry', urgent: true, clientId: 'step-0' }))
        .toMatchObject({ delivery: 'queued', reason: 'quiet', itemId: expected[0]!.id, queued: 100 });
      await w.gw.listen.idle();
      expect(inputs(w, target)).toHaveLength(2); // Only the role card and the human turn.
      expect(turns(w, target)).toBe(1);
    } finally {
      release();
    }
    await until(() => turns(w, target) === 2);
    const holder = await session(w, target);
    await expect(senders[0]!.listenSummary({ target })).rejects.toMatchObject({ code: 'forbidden' });
    const before = await holder.listenSummary({ target });
    expect(before.count).toBe(100);
    expect(before.hasMore).toBe(false);
    expect(before.groups).toMatchObject([
      { topic: 'flow-build', count: 50, sample: { id: expected[94]!.id, summary: expected[94]!.summary } },
      { topic: 'flow-test', count: 40, sample: { id: expected[98]!.id } },
      { from: workers[9], count: 10, sample: { id: expected[99]!.id } },
    ]);
    expect(JSON.stringify(before)).not.toContain('details from');
    expect(before.groups.flatMap((g) => g.ids).sort()).toEqual(expected.map((i) => i.id).sort());
    const records = (await owner.itemsList({ kind: 'tell', sessionKey: target, limit: 150 })).items;
    const parked = records.filter((r) => r.destinations.some((d) => d.kind === 'agent' && d.mode === 'quiet'));
    expect(parked).toHaveLength(100);
    expect(parked.filter((r) => r.topic === 'flow-build')).toHaveLength(50);
    expect(parked.every((r) => r.urgent === undefined && !r.wentToNobody)).toBe(true);

    // Neither a summary nor a tell-only pull may suppress a blocking question. An urgent tell bypasses pull grace.
    expect((await holder.listenNext({ target, kinds: ['tell'], topic: 'absent' })).items).toEqual([]);
    const urgent = await shim<SessionTellResult>(w, 's:caller', ['tell', role, 'interrupt', '--urgent', '--topic', 'flow-test', '--id', 'urgent-1']);
    expect(urgent).toMatchObject({ delivery: 'delivered', channel: 'input' });
    await until(() => turns(w, target) === 3);
    const caller = await session(w, 's:caller');
    expect(await caller.tell({ target: role, line: 'retry', clientId: 'urgent-1' })).toMatchObject({ itemId: urgent.itemId, delivery: 'delivered' });
    const ask = await caller.ask({ target: role, line: 'accept this change?', waiter: { session: 's:caller' }, clientId: 'ask-1' });
    expect(ask).toMatchObject({ delivery: 'delivered', channel: 'input', waitId: expect.any(String) });
    await until(() => turns(w, 's:caller') === 1 && turns(w, target) === 4);
    expect(inputs(w, target)).toHaveLength(4);
    expect(hints(w, target)).toBe(1);
    expect(JSON.stringify(inputs(w, target))).not.toContain('details from');
    expect(await holder.listenSummary({ target })).toEqual(before);
    const interactive = (await owner.itemsList({ sessionKey: target, kinds: ['tell', 'ask'], limit: 150 })).items;
    expect(interactive.find((r) => r.id === 'li:' + urgent.itemId)).toMatchObject({
      topic: 'flow-test', urgent: true, destinations: [{ mode: 'wake', outcome: 'delivered' }],
    });
    expect(interactive.find((r) => r.id === 'li:' + ask.itemId)).toMatchObject({ destinations: [{ mode: 'wake' }] });
    expect(interactive.some((r) => r.wentToNobody)).toBe(false);
    await w.stop();

    now += 75_000;
    const resumed = await daemon({ dir: w.dir, gateway, script: ok });
    const admin = await resumed.client();
    expect(await admin.listenSummary({ target })).toEqual(before);
    expect((await admin.roleHandover({ role: 'lead', to, handoff: 'docs/project.md' })).moved).toMatchObject({ items: 100, listeners: 0 });
    await until(() => turns(resumed, to) === 1);
    expect(inputs(resumed, to)).toHaveLength(1);
    expect(JSON.stringify(inputs(resumed, to))).not.toContain('details from');
    expect((await admin.listenSummary({ target })).count).toBe(0);
    expect(await (await session(resumed, workers[0]!)).tell({ target: role, line: 'retry after move', clientId: 'step-0' }))
      .toMatchObject({ itemId: expected[0]!.id, queued: 100, to });
    const preview = await shim<ListenSummaryResult>(resumed, to, ['listen', '--summary', '--limit', '37']);
    expect(preview).toMatchObject({ count: 37, hasMore: true, nextCursor: expect.any(String) });
    const rest = JSON.parse(await host(resumed, ['listen', '--summary', '--target', to, '--cursor', preview.nextCursor!, '--json'])) as ListenSummaryResult;
    expect(rest).toMatchObject({ count: 63, hasMore: false });
    expect(await admin.listenSummary({ target: to, cursor: rest.nextCursor })).toMatchObject({ count: 0, hasMore: false, nextCursor: rest.nextCursor });
    expect([...preview.groups, ...rest.groups].flatMap((g) => g.ids).sort()).toEqual(expected.map((i) => i.id).sort());
    const plain = await host(resumed, ['listen', '--summary', '--target', to, '--topic', 'flow-test']);
    expect(plain).toContain('40 unread tells');
    expect(plain).toContain(`aio listen --once --target ${to} --item ${expected[98]!.id}`);
    expect(plain).toContain(`aio listen --once --for tell --target ${to} --topic flow-test`);

    const original = 'li:' + expected[98]!.id;
    expect(plain).toContain(`aio items --original ${original}`);
    expect(await shim(resumed, to, ['items', '--original', original]))
      .toMatchObject({ items: [{ id: original, body: expected[98]!.body, topic: 'flow-test' }] });
    expect(await shim(resumed, target, ['items', '--original', original])).toMatchObject({ items: [] });
    for (const item of expected) {
      const id = 'li:' + item.id;
      expect(resumed.gw.ioItems.listOfSession(to, { originalId: id })).toMatchObject({
        ok: true, value: { items: [{ id, summary: item.summary, body: item.body, destinations: [{ mode: 'quiet' }] }] },
      });
    }
    expect((await admin.listenSummary({ target: to })).count).toBe(100);
    const first = await shim<ListenNextResult>(resumed, to, ['listen', '--once', '--item', expected[0]!.id]);
    expect(first.remaining).toBe(99);
    const drained: ListenItem[] = [...first.items];
    for (let page = 0; page < 5; page++) {
      const next = await shim<ListenNextResult>(resumed, to, ['listen', '--once', '--for', 'tell']);
      expect(next.items).toHaveLength(Math.min(LISTEN_LIMITS.maxBatch, 99 - page * LISTEN_LIMITS.maxBatch));
      drained.push(...next.items);
    }
    expect(drained).toMatchObject(expected);
    expect(new Set(drained.map((i) => i.id)).size).toBe(100);
    expect(drained.every((i) => i.target === to && i.state === 'delivered')).toBe(true);
    expect(JSON.parse(await host(resumed, ['listen', '--target', to, '--once', '--for', 'tell', '--json']))).toMatchObject({ items: [], remaining: 0 });
    expect((await admin.listenSummary({ target: to })).count).toBe(0);
    const after = (await admin.itemsList({ kind: 'tell', sessionKey: to, limit: 150 })).items;
    expect(after.filter((r) => r.destinations.some((d) => d.kind === 'agent' && d.mode === 'pull' && d.outcome === 'delivered'))).toHaveLength(100);
    expect(after.some((r) => r.wentToNobody)).toBe(false);
    expect(await shim(resumed, to, ['items', '--original', original])).toMatchObject({
      items: [{ id: original, body: expected[98]!.body, destinations: [{ mode: 'pull' }] }],
    });
  }, 20_000);

  it('honors explicit push even for parked notices, stops at expiry and never infers urgency or a historical method #RF-24 #RF-23', async () => {
    let now = Date.now() - 120_000;
    const w = await daemon({ script: ok, gateway: { reachListen: { now: () => now } } });
    const owner = await w.client();
    const target = 's:receiver';
    for (const sessionKey of ['s:source', target]) await owner.createSession({ sessionKey });
    const from = await session(w, 's:source');
    const c = await session(w, target);
    const first = await from.tell({ target, line: 'now!', topic: 'flow', urgent: false });
    expect(first).toMatchObject({ delivery: 'queued', reason: 'quiet' });
    await c.listenAdd({ target, channel: { via: 'input' }, kinds: ['tell'], ttlMinutes: 1 });
    await until(() => turns(w, target) === 1);
    expect(await from.tell({ target, line: 'progress', topic: 'flow' })).toMatchObject({ delivery: 'delivered', channel: 'input' });
    await until(() => turns(w, target) === 2);
    const record = async () => (await owner.itemsList({ kind: 'tell', sessionKey: target })).items.find((r) => r.id === 'li:' + first.itemId);
    expect(await record()).toMatchObject({ topic: 'flow', urgent: false, destinations: [{ mode: 'listen', outcome: 'delivered' }] });
    now += 65_000;
    expect(await from.tell({ target, line: 'urgent' })).toMatchObject({ delivery: 'queued', reason: 'quiet' });
    w.gw.listen.manager.retryDeferred();
    await w.gw.listen.idle();
    expect(inputs(w, target)).toHaveLength(2);
    expect((await c.listenNext({ target, item: 'li:' + first.itemId })).items[0]).toMatchObject({ urgent: false, topic: 'flow' });
    expect((await record())?.destinations).toMatchObject([{ mode: 'listen' }]);
    // Rows from before delivery tracking lack evidence, even if a listener exists today.
    w.gw.listen.manager.db.prepare('UPDATE listen_items SET delivery_mode = NULL, urgent = NULL, topic = NULL WHERE id = ?').run(first.itemId!);
    const legacy = await record();
    expect(legacy!.destinations[0]).not.toHaveProperty('mode');
    expect(legacy).not.toHaveProperty('urgent');
    expect(legacy).not.toHaveProperty('topic');
    const direct = JSON.parse(await host(w, ['tell', target, 'human note', '--json']));
    expect(direct).toMatchObject({ delivery: 'delivered', channel: 'input' });
    await until(() => turns(w, target) === 3);
    expect(JSON.parse(await host(w, ['tell', target, 'explicit sender', '--from', 's:source', '--topic', 'flow', '--json'])))
      .toMatchObject({ delivery: 'queued', reason: 'quiet' });
    expect(JSON.parse(await host(w, ['tell', target, 'interrupt', '--urgent', '--topic', 'flow', '--json'])))
      .toMatchObject({ delivery: 'delivered', channel: 'input' });
    await until(() => turns(w, target) === 4);
    expect((await c.listenSummary({ target })).count).toBe(2);
  });

  it('keeps queued tells silent when the listener expires and drains only the chosen topic alongside a waiting ask #RF-24', async () => {
    let now = Date.now() - 180_000;
    const w = await daemon({ script: ok, gateway: { reachListen: { now: () => now } } });
    const admin = await w.client();
    const target = 's:recipient';
    for (const sessionKey of ['s:sender', target]) await admin.createSession({ sessionKey });
    const sender = await session(w, 's:sender');
    const recipient = await session(w, target);
    await recipient.listenAdd({ target, channel: { via: 'queue' }, ttlMinutes: 1, kinds: ['tell'] });
    const a = await sender.tell({ target, line: 'first', topic: 'build' });
    const b = await sender.tell({ target, line: 'second', topic: 'test', body: 'full details' });
    expect(a.channel).toBe('queue');
    now += 61_000;
    w.gw.listen.manager.retryDeferred();
    await w.gw.listen.idle();
    expect(inputs(w, target)).toEqual([]);
    expect((await recipient.listenList({ target })).listeners).toEqual([]);
    await recipient.listenHold({ target, hold: true });
    const ask = await sender.ask({ target, line: 'ready?', waiter: { session: 's:sender' } });
    const preview = await host(w, ['listen', '--summary', '--target', target, '--json']);
    expect(JSON.parse(preview)).toMatchObject({ count: 2, groups: [{ ids: [a.itemId] }, { ids: [b.itemId] }] });
    expect(preview).not.toContain('ready?');
    expect(JSON.parse(preview)).not.toHaveProperty('subjects');
    const latest = ['listen', '--summary', '--latest', '--limit', '1'];
    const json = await host(w, [...latest, '--target', target, '--json']);
    expect(json.indexOf('"subjects"')).toBeLessThan(json.indexOf('"groups"'));
    expect(json).not.toContain('full details');
    const page = JSON.parse(json);
    expect(page).toMatchObject({ subjects: [{ id: b.itemId, summary: 'second' }], hasMore: true });
    const text = await host(w, [...latest, '--target', target]);
    expect(text).toBe(`${b.itemId}\ts:sender\ttopic=test\tsecond\nMore (earlier): aio listen --summary --latest --target ${target} --cursor ${page.nextCursor}\n`);
    const earlier = [...latest, '--cursor', page.nextCursor];
    expect(await host(w, [...earlier, '--target', target])).toBe(`${a.itemId}\ts:sender\ttopic=build\tfirst\n`);
    expect(await shim(w, target, earlier)).toMatchObject({ subjects: [{ id: a.itemId }], hasMore: false });
    for (const args of [['listen', '--latest'], [...latest, '--once'], [...latest, '--cursor', '1'], ['listen', '--summary', '--cursor', page.nextCursor]]) {
      await expect(cli([...args, '--socket', w.config.socketPath])).rejects.toThrow(/--latest requires|invalid summary cursor/);
    }
    await expect(sender.listenSummary({ target, latest: true })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(recipient.listenSummary({ target, cursor: page.nextCursor })).rejects.toMatchObject({ code: 'bad_request' });
    expect(await host(w, ['listen', '--target', target, '--once', '--for', 'tell', '--topic', 'test']))
      .toContain(`${b.itemId}\ttell topic=test\ts:sender\tsecond\n  | full details`);
    expect((await recipient.listenNext({ target, kinds: ['tell'] })).items).toMatchObject([{ id: a.itemId }]);
    expect((await recipient.listenNext({ target, kinds: ['tell'] })).items).toEqual([]);
    expect((await recipient.listenNext({ target, kinds: ['ask'] })).items).toMatchObject([{ id: ask.itemId, summary: 'ready?' }]);
    expect(inputs(w, target)).toEqual([]);
  });

  it('keeps an explicit MCP reply available by request and item without waking the asker #CF-6 #RF-24', async () => {
    const w = await daemon({ script: ok, raw: { outputTools: true } });
    const owner = await w.client();
    const from = 's:asker';
    const target = 's:worker';
    for (const key of [from, target]) {
      await owner.input(key, 'begin');
      await until(() => turns(w, key) === 1);
    }
    const binding = (key: string) => w.harness.sessions.find((s) => s.args.sessionKey === key)!.args.mcp;
    const asker = binding(from);
    const worker = binding(target);
    const caller = await session(w, from);
    const reader = await session(w, target);
    await owner.listenHold({ target, hold: true });
    const topic = 'project';
    const ask = { target, waiter: { session: from }, topic };
    const first = await caller.ask({ ...ask, line: 'report?' });
    const second = await caller.ask({ ...ask, line: 'decision?' });
    const questions = await reader.listenNext({ target, kinds: ['ask'], once: true });
    expect(questions.items).toMatchObject([{ id: first.itemId }, { id: second.itemId }]);
    const reply = { target: questions.items[0]!.replyTo!, line: 'report ready' };
    for (const invalid of [
      { ...reply, quiet: true, urgent: true },
      { ...reply, expect: 'quiet', urgent: true },
      { ...reply, expect: 'quiet', target: from },
    ]) {
      const rejected = await mcpCall(worker, 'agent_tell', invalid, JSON.stringify(invalid));
      expect(rejected.isError, rejected.text).toBe(true);
    }
    const body = '完整信息🚲\n'.repeat(8_000) + '最后一条';
    const call = async (binding: typeof worker, name: string, args: Record<string, unknown>, id: string) => {
      const result = await mcpCall(binding, name, args, id);
      expect(result.isError, result.text).toBe(false);
      return JSON.parse(result.text);
    };
    const due = await call(worker, 'listen_summary', { topic, latest: true, limit: 1 }, 'questions');
    expect(due).toMatchObject({ count: 0, answerDue: { items: [{ id: second.itemId }] } });
    expect(await call(worker, 'listen_summary', { topic, cursor: due.answerDue.nextCursor }, 'more-questions'))
      .toMatchObject({ answerDue: { items: [{ id: first.itemId, replyTo: reply.target }] } });
    for (const mode of [{ quiet: true }, { expect: 'quiet' }]) {
      expect(await call(worker, 'agent_tell', { ...reply, ...mode, body, extra: 'ignored' }, 'report'))
        .toMatchObject({ delivery: 'delivered', itemId: first.itemId, reason: 'quiet' });
    }
    await w.gw.listen.manager.idle();
    expect(inputs(w, from)).toHaveLength(1);
    const requestId = first.requestId;
    const preview = await call(asker, 'listen_summary', {}, 'preview');
    expect(preview).toMatchObject({ count: 1, groups: [{ requestId, topic, from: target, ids: [expect.any(String)] }] });
    expect(JSON.stringify(preview)).not.toContain('完整信息');
    const item = preview.groups[0].ids[0];
    await call(worker, 'agent_tell', { target: from, line: 'notice' }, 'notice');
    expect(await call(asker, 'listen_next', {}, 'batch')).toMatchObject({ items: [{ kind: 'tell', summary: 'notice' }], remaining: 1 });
    expect(await call(asker, 'listen_summary', { latest: true, topic }, 'latest'))
      .toMatchObject({ subjects: [{ id: item, requestId, topic }] });
    const page = (await call(asker, 'listen_next', { item }, 'first')).items[0];
    expect(page).toMatchObject({ id: item, requestId, topic, replyMode: 'quiet', summary: reply.line, bodyNext: expect.any(Number) });
    const last = (await call(asker, 'listen_next', { item, bodyOffset: page.bodyNext }, 'last')).items[0];
    expect(last.bodyNext).toBeUndefined();
    expect(page.body + last.body === body).toBe(true);
    expect((await call(asker, 'listen_summary', {}, 'empty')).count).toBe(0);
    const thread = await caller.itemsList({ askId: requestId, topic });
    expect(thread.items.filter(i => i.code === 'answer')).toMatchObject([{ id: page.bodyRef }]);
    const original = (await caller.itemsList({ originalId: page.bodyRef })).items[0]!;
    expect(original.body === page.body).toBe(true);
    expect(original.bodyNext).toBe(page.bodyNext);
    expect((await reader.listenNext({ target, item: first.itemId, once: true })).items)
      .toMatchObject([{ id: first.itemId, summary: 'report?', topic }]);
    await call(worker, 'agent_tell', { target: questions.items[1]!.replyTo!, line: 'decision ready' }, 'regular');
    await until(() => turns(w, from) === 2);
    expect(inputs(w, from)).toHaveLength(2);
    expect(JSON.stringify(inputs(w, from)[1])).toContain('decision ready');
    expect(JSON.stringify(inputs(w, from)[1])).not.toContain(reply.line);
  });

  it('reaches the same session-scoped operations over real MCP and leaves unanswered asks out of the preview and drain #CF-6 #RF-24', async () => {
    const w = await daemon({ script: ok, raw: { outputTools: true } });
    const owner = await w.client();
    const target = 's:reader';
    for (const key of ['s:sender', target]) {
      await owner.input(key, 'begin');
      await until(() => turns(w, key) === 1);
    }
    const binding = (key: string) => w.harness.sessions.find((s) => s.args.sessionKey === key)!.args.mcp;
    const a = binding('s:sender');
    const b = binding(target);
    expect(await mcpTools(a)).toEqual(expect.arrayContaining(['agent_tell', 'listen_summary', 'listen_next']));
    const args = { target, topic: 'flow', line: 'progress', body: 'full text' };
    const sent = await mcpCall(a, 'agent_tell', args, 'notice');
    expect(sent.isError, sent.text).toBe(false);
    const id = JSON.parse(sent.text).itemId;
    expect(JSON.parse((await mcpCall(a, 'agent_tell', args, 'notice')).text)).toMatchObject({ itemId: id, queued: 1 });
    expect(JSON.parse((await mcpCall(a, 'listen_summary', {}, 'own')).text).count).toBe(0);
    await owner.listenHold({ target, hold: true });
    await owner.ask({ target, line: 'question', waiter: { person: 'me', route: 'none' } });
    const latest = await mcpCall(b, 'listen_summary', { latest: true, topic: 'flow', limit: 1 }, 'latest');
    expect(JSON.parse(latest.text)).toMatchObject({ subjects: [{ id, topic: 'flow', from: 's:sender' }], hasMore: false });
    expect(latest.text).not.toContain('full text');
    const summary = JSON.parse((await mcpCall(b, 'listen_summary', { topic: 'flow' }, 'summary')).text);
    expect(summary).toMatchObject({ count: 1, groups: [{ ids: [id], topic: 'flow', sample: { from: 's:sender' } }] });
    expect(JSON.parse((await mcpCall(b, 'listen_next', { topic: 'flow' }, 'next')).text))
      .toMatchObject({ items: [{ id, topic: 'flow', body: 'full text' }], remaining: 1 });
    expect(JSON.parse((await mcpCall(b, 'listen_next', {}, 'empty')).text)).toMatchObject({ items: [], remaining: 1 });
    expect(JSON.parse((await mcpCall(b, 'listen_next', { item: id }, 'read')).text)).toMatchObject({ items: [{ id, body: 'full text' }] });
    const body = '完整信息🚲\n'.repeat(8_000) + '最后一条';
    const long = await mcpCall(a, 'agent_tell', { ...args, body }, 'large');
    expect(long.isError, long.text).toBe(false);
    const ref = 'li:' + JSON.parse(long.text).itemId;
    const batch = JSON.parse((await mcpCall(b, 'listen_next', { topic: 'flow' }, 'claim')).text);
    expect(batch.items[0]).toMatchObject({ bodyRef: ref });
    expect(batch.items[0]).not.toHaveProperty('body');
    const first = JSON.parse((await mcpCall(b, 'listen_next', { item: ref }, 'page-1')).text).items[0];
    expect(first.bodyNext).toBe(first.body.length);
    const last = JSON.parse((await mcpCall(b, 'listen_next', { item: ref, bodyOffset: first.bodyNext }, 'page-2')).text).items[0];
    expect(last.bodyNext).toBeUndefined();
    expect(first.body + last.body === body).toBe(true);
    expect((await owner.listenNext({ target, kinds: ['ask'] })).items).toMatchObject([{ kind: 'ask', summary: 'question' }]);
    await owner.listenHold({ target, hold: false });
    expect(JSON.parse((await mcpCall(a, 'agent_tell', { ...args, urgent: true }, 'urgent')).text))
      .toMatchObject({ delivery: 'delivered', channel: 'input' });
    await until(() => turns(w, target) === 2);
    expect(inputs(w, target)).toHaveLength(2);
  });
});
