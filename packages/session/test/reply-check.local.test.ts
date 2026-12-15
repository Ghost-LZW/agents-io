import { expect, it, vi } from 'vitest';
import { FakeChannel, defaultChannelCaps } from '@agents-io/testkit';
import { MemoryOutboxStore, Outbox } from '../src/index.js';

const delivery = {
  operationId: 'host:op', sessionKey: 'host:client',
  route: { channel: 'open-lark', account: 'test', conversationId: 'chat', replyToMessageId: 'source' },
  ifUnanswered: true as const, msg: { text: 'Example reply' },
};
const adapter = () => Object.assign(new FakeChannel('open-lark', { ...defaultChannelCaps, outboundDedup: { windowMs: 60000 } }), { supportsReplyCheck: true });
const stopped = (replyCheck: string) => Object.assign(new Error('private error'), { retryable: false, replyCheck });
const transient = () => Object.assign(new Error('private error'), { retryable: true });

it('keeps the check on an explicitly requested retry and joins concurrent calls', async () => {
  const channel = adapter();
  const store = new MemoryOutboxStore();
  const sleep = vi.fn(async () => {
    const mark = store.inFlight(delivery.operationId);
    expect(mark).toMatchObject({ ifUnanswered: true, msg: delivery.msg, attempts: 1 });
    expect(mark).not.toHaveProperty('preview');
  });
  const outbox = new Outbox({ store, sleep });
  const write = channel.send.bind(channel);
  const send = vi.spyOn(channel, 'send').mockRejectedValueOnce(transient())
    .mockImplementation(async (...args) => ({ ...await write(...args), replyCheck: 'unverified' }));
  const [first, second] = await Promise.all([
    outbox.send(channel, delivery),
    outbox.send(channel, { ...delivery, ifUnanswered: undefined, msg: { text: 'ignored' } }),
  ]);
  expect(first).toEqual(second);
  expect(first).toMatchObject({ status: 'delivered', replyCheck: 'unverified', providerMessageId: 'm1', attempts: 2 });
  expect(first).not.toHaveProperty('error');
  expect(sleep).toHaveBeenCalledOnce();
  const op = { operationId: delivery.operationId, ifUnanswered: true };
  expect(send.mock.calls.map(c => c[2])).toEqual([op, op]);
  expect(channel.sent).toHaveLength(1);
  expect(channel.sent[0]?.msg).toEqual(delivery.msg);
});

it('refuses unsupported checks before the adapter can write, including on retry', async () => {
  const channel = adapter();
  const send = vi.spyOn(channel, 'send');
  channel.supportsReplyCheck = false;
  const first = await new Outbox().send(channel, delivery);
  expect(first.status).toBe('rejected');
  expect(send).not.toHaveBeenCalled();
  channel.supportsReplyCheck = true;
  send.mockRejectedValueOnce(transient());
  const next = await new Outbox({ sleep: async () => { channel.supportsReplyCheck = false; } }).send(channel, delivery);
  expect(next.status).toBe('unknown');
  expect(send).toHaveBeenCalledOnce();
  expect(channel.sent).toEqual([]);
});

it('never replays a guarded mark on the wrong channel or with an invalid quote', async () => {
  const channel = adapter();
  const send = vi.spyOn(channel, 'send');
  const store = new MemoryOutboxStore();
  for (const [id, route] of [
    ['wrong-channel', { ...delivery.route, channel: 'other' }],
    ['unquoted', { ...delivery.route, replyToMessageId: undefined }],
    ['blank', { ...delivery.route, conversationId: ' ' }],
  ] as const) {
    store.begin({ ...delivery, operationId: id, route, attempts: 1, startedAt: Date.now() });
  }
  const results = await new Outbox({ store }).recoverAsync({ resolveChannel: () => channel });
  expect(results.map(r => r.status)).toEqual(['unknown', 'unknown', 'unknown']);
  expect(send).not.toHaveBeenCalled();
});

it('does not treat generic errors or invalid markers as a skip or a successful send', async () => {
  for (const [error, status] of [
    [new Error('already_replied'), 'unknown'],
    [Object.assign(new Error('private error'), { replyCheck: 'already_replied' }), 'unknown'],
    [Object.assign(new Error('private error'), { retryable: false }), 'rejected'],
    [stopped('unverified'), 'rejected'],
    [stopped('other'), 'rejected'],
    [{ retryable: false, replyCheck: 'already_replied' }, 'rejected'],
  ] as const) {
    const channel = adapter();
    const send = vi.spyOn(channel, 'send').mockRejectedValueOnce(error);
    const rec = await new Outbox().send(channel, delivery);
    expect(send).toHaveBeenCalledOnce();
    expect(rec).toMatchObject({ status, attempts: 1, error: 'quoted reply delivery failed' });
    expect(rec).not.toHaveProperty('replyCheck');
    expect(JSON.stringify(rec)).not.toMatch(/private|already_replied/);
  }
  const ordinary = adapter();
  vi.spyOn(ordinary, 'send').mockRejectedValue(stopped('already_replied'));
  const rec = await new Outbox().send(ordinary, { ...delivery, ifUnanswered: undefined });
  expect(rec.status).toBe('rejected');
  expect(rec).not.toHaveProperty('replyCheck');
});

it('leaves a timed-out write uncertain even if the provider later reports a check outcome', async () => {
  const channel = adapter();
  let reject!: (error: Error) => void;
  const send = vi.spyOn(channel, 'send').mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
  const outbox = new Outbox({ attemptTimeoutMs: 15 });
  const rec = await outbox.send(channel, delivery);
  expect(rec).toMatchObject({ status: 'unknown', attempts: 1 });
  reject(stopped('already_replied'));
  expect(await outbox.send(channel, delivery)).toEqual(rec);
  expect(rec).not.toHaveProperty('replyCheck');
  expect(send).toHaveBeenCalledOnce();
});

it('never declares an earlier ambiguous write skipped on a later exact match', async () => {
  const channel = adapter();
  const send = vi.spyOn(channel, 'send').mockRejectedValueOnce(transient()).mockRejectedValue(stopped('already_replied'));
  const retry = await new Outbox({ sleep: async () => {} }).send(channel, delivery);
  expect(retry).toMatchObject({ status: 'unknown', attempts: 2 });
  expect(retry).not.toHaveProperty('replyCheck');
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([stopped('already_replied'), new Error('send failed')])('does not fall back after a guarded replay fails (%s)', async error => {
  const channel = adapter();
  const send = vi.spyOn(channel, 'send').mockRejectedValueOnce(error);
  const store = new MemoryOutboxStore();
  store.begin({ ...delivery, attempts: 1, startedAt: Date.now() });
  const outbox = new Outbox({ store });
  const [replay] = await outbox.recoverAsync({ resolveChannel: () => channel });
  expect(replay).toMatchObject({ status: 'unknown', attempts: 2 });
  expect(replay).not.toHaveProperty('replyCheck');
  expect(await outbox.send(channel, delivery)).toEqual(replay);
  expect(send).toHaveBeenCalledExactlyOnceWith(delivery.route, delivery.msg, { operationId: delivery.operationId, replay: true, ifUnanswered: true });
  expect(channel.sent).toEqual([]);
});
