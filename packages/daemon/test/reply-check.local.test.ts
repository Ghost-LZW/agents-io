import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { LocalClient } from '@agents-io/kernel';
import { DeliverResult, EffectExplanation, check, type InboundRoutingRecord } from '@agents-io/protocol';
import type { InFlightDelivery } from '@agents-io/session';
import { FakeChannel, defaultChannelCaps, fakeEnvelope } from '@agents-io/testkit';
import { cli } from './cli-helpers.js';
import { daemon, type World } from './helpers.js';

const base = { channel: 'open-lark', account: 'default', conversationId: 'c1' };
const quote = { ...base, replyToMessageId: 'source' };
const legacy = { ...base, replyTo: 'source' };
const message = { text: 'Example reply' };
const raw = {
  backends: { alpha: {}, beta: {} },
  bindings: [
    { id: 'primary', match: { channel: base.channel }, on: 'host', to: 'alpha' },
    { id: 'secondary', match: { channel: base.channel, keywords: ['both'] }, on: 'host', to: 'beta' },
  ],
};
const auto: InboundRoutingRecord = {
  sourceKey: 'opaque-key', sourceRef: 'opaque-ref', site: 'test', action: 'route',
  operationId: 'observe', status: 'queued', personalInbox: false, replyPolicy: 'auto_verify_and_reply',
};

function provider(replyCheck: 'checked' | 'unverified' = 'checked') {
  const channel = Object.assign(new FakeChannel(base.channel, {
    ...defaultChannelCaps, outboundDedup: { windowMs: 60000 },
  }), { supportsReplyCheck: true });
  const write = channel.send.bind(channel);
  channel.send = async (route, msg, op) => ({
    ...await write(route, msg, op),
    ...(op.ifUnanswered ? { replyCheck } : {}),
  });
  return channel;
}

async function start(channel = provider(), dir?: string) {
  const w = await daemon({ raw, moreChannels: [channel], dir });
  const host = await w.host();
  return { w, host, channel };
}

function send(w: World, operationId: string, route: object, flags: string[] = [], text = message.text) {
  return cli(['send', '--socket', w.config.socketPath, '--operation-id', operationId, '--route', JSON.stringify(route), '--text', text, ...flags]);
}

async function expectRecorded(w: World, value: DeliverResult) {
  const { operationId: id, duplicate, ...delivery } = value;
  const operationId = 'host:' + id;
  const { sessionKey, route, status, replyCheck, providerMessageId } = delivery;
  const outcome = {
    operationId, route, result: status,
    ...(replyCheck ? { replyCheck } : {}),
    ...(providerMessageId ? { providerMessageId } : {}),
  };
  expect(w.gw.records.get(operationId)).toEqual({ operationId, ...delivery });
  expect(w.gw.records.allInFlight()).toEqual([]);
  const row = w.gw.records.db.prepare('SELECT sent_message_id, json FROM daemon_outbound WHERE operation_id = ?').get(operationId);
  expect(row?.sent_message_id).toBe(providerMessageId ?? null);
  const record = JSON.parse(String(row?.json));
  expect(record).toEqual({ ...outcome, sessionKey, channel: route.channel, at: expect.any(Number) });
  const events = w.gw.hub.log.read(sessionKey, 0).map(e => e.body).filter(b => b.t === 'delivery.settled' && b.operationId === operationId);
  expect(events).toEqual([{ t: 'delivery.settled', ...outcome }]);
  const result = await cli(['explain', operationId, '--socket', w.config.socketPath]);
  expect(result.code).toBe(0);
  const effect = JSON.parse(result.out);
  expect(check(EffectExplanation, effect)).toBe(true);
  expect(effect).toEqual({ ...outcome, sessionKey, inputIds: [], at: record.at });
  return effect;
}

it('checks once at send for old CLI instructions and host deliver, including after ack, body pruning and restart', async () => {
  const { w, host, channel } = await start();
  await channel.inject({ id: 'source', conversation: { kind: 'group', id: 'c1' } });
  await host.inboundReceipt('backend:alpha', 1, [auto, { ...auto, operationId: 'second' }]);
  expect(channel.sent).toHaveLength(0);
  const policy = vi.spyOn(w.gw.ioItems, 'hasReplyPolicy');
  const wire = vi.spyOn(LocalClient.prototype, 'deliver');
  try {
    for (const [id, route] of [['old', legacy], ['current', quote]] as const) {
      const result = await send(w, id, route);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ operationId: id, status: 'delivered', route: quote });
      expect(wire).toHaveBeenLastCalledWith({ operationId: id, route: quote, message });
      expect(channel.sent.at(-1)).toMatchObject({ route: quote, op: { operationId: 'host:' + id, ifUnanswered: true } });
    }
  } finally {
    wire.mockRestore();
  }
  expect(policy).toHaveBeenCalledTimes(2);
  const rich = { ...message, channelData: { manualReply: true, ifUnanswered: false, replyTo: 'other' } };
  await host.deliver({ operationId: 'direct', route: { ...legacy, threadId: 'thread' }, message: rich, ifUnanswered: false });
  expect(channel.sent[2]?.route).toEqual({ ...quote, threadId: 'thread' });
  expect(channel.sent[2]?.op).toEqual({ operationId: 'host:direct', ifUnanswered: true });
  expect(channel.sent[2]?.msg).toEqual(rich);
  expect(channel.historyCalls).toEqual([]);
  expect(w.harness.sessions).toEqual([]);
  expect((await host.noticesRead({ all: true })).notices).toEqual([]);
  await host.inboundAck('backend:alpha', 1);
  w.gw.hostQueue.db.exec('UPDATE host_inbound SET at = 0');
  expect(w.gw.hostQueue.prune()).toBe(1);
  await w.stop();
  const next = await start(provider(), w.dir);
  expect((await send(next.w, 'later', legacy)).code).toBe(0);
  expect(next.channel.sent[0]?.op).toEqual({ operationId: 'host:later', ifUnanswered: true });
});

it('only opts in for the exact source and account, or explicitly for another valid quote', async () => {
  const { w, host, channel } = await start();
  await w.gw.accept(fakeEnvelope({ channel: base.channel, account: 'different', id: 'source' }));
  await host.inboundReceipt('backend:alpha', 1, [auto]);
  await channel.inject({ id: 'source' });
  await host.inboundReceipt('backend:alpha', 2, [{ ...auto, replyPolicy: 'manual_only' }]);
  await channel.inject({ id: 'notice' });
  await host.inboundReceipt('backend:alpha', 3, [{ ...auto, replyPolicy: 'notify_only' }]);
  await channel.inject({ id: 'automatic' });
  await host.inboundReceipt('backend:alpha', 4, [auto]);
  const manual = { ...base, replyTo: 'automatic' };
  for (const [id, route] of [['other-policy', quote], ['notice', { ...base, replyTo: 'notice' }], ['new', base],
    ['similar', { ...base, replyTo: 'automatic-more' }]] as const) {
    await host.deliver({ operationId: id, route, message: { ...message, channelData: { ifUnanswered: true } } });
  }
  expect((await send(w, 'manual', manual, ['--manual-reply'])).code).toBe(0);
  expect(channel.sent).toHaveLength(5);
  expect(channel.sent.every(r => !('ifUnanswered' in r.op))).toBe(true);
  expect(channel.sent[4]?.route).toEqual({ ...base, replyToMessageId: 'automatic' });
  const noReceipt = { ...base, replyTo: 'unrouted' };
  expect((await send(w, 'check', noReceipt, ['--if-unanswered'])).code).toBe(0);
  expect(channel.sent[5]?.op).toEqual({ operationId: 'host:check', ifUnanswered: true });
  await host.deliver({ operationId: 'other', route: { ...quote, channel: 'fake' }, message });
  expect(w.chat.sent[0]?.op).toEqual({ operationId: 'host:other' });
  await host.deliverUpdate({ operationId: 'edit', providerMessageId: channel.sent[4]!.providerMessageId, route: { ...base, replyToMessageId: 'automatic' }, sequence: 1, message });
  expect(channel.sent[4]?.edits).toEqual([message]);
});

it('binds each receipt operation to the same feed and proof, without expanding backend grants', async () => {
  const { w, host, channel } = await start();
  await channel.inject({ id: 'source', text: 'both' });
  await host.inboundReceipt('backend:alpha', 1, [{ ...auto, operationId: 'a', replyPolicy: 'notify_only' }]);
  await host.inboundReceipt('backend:beta', 2, [{ ...auto, operationId: 'b' }]);
  for (const backend of ['alpha', 'beta']) {
    const { c, hello } = await w.backend(backend);
    expect(hello.features).toContain('deliver.replyCheck');
    await c.deliver({ operationId: 'answer', route: legacy, message });
    for (const options of [{}, { ifUnanswered: true }, { manualReply: true }]) {
      await expect(c.deliver({ operationId: 'forged', route: { ...base, replyTo: 'not-granted' }, message, ...options }))
        .rejects.toMatchObject({ code: 'route_not_allowed' });
    }
  }
  expect(channel.sent.map(r => r.op)).toEqual([
    { operationId: 'backend:alpha:answer' }, { operationId: 'backend:beta:answer', ifUnanswered: true },
  ]);
  await host.backendsForget('beta');
  await host.deliver({ operationId: 'after-forget', route: legacy, message });
  expect(channel.sent.at(-1)?.op).toEqual({ operationId: 'host:after-forget' });
  // Revisions can share an input id, but the new cursor has no proof of the first envelope.
  await channel.inject({ id: 'revision', revisionOf: 'source', text: 'revised' });
  await host.inboundReceipt('backend:alpha', 3, [{ ...auto, operationId: 'revision' }]);
  expect(w.gw.ioItems.hasReplyPolicy(quote, auto.replyPolicy!)).toBe(false);
  expect(w.gw.ioItems.hasReplyPolicy({ ...base, replyToMessageId: 'revision' }, auto.replyPolicy!)).toBe(false);
});

it('rejects invalid quotes, mixed options, edits, unknown accounts and wrong conversations before sending', async () => {
  const { w, host, channel } = await start();
  await channel.inject({ id: 'source' });
  await host.inboundReceipt('backend:alpha', 1, [auto]);
  const invalid = [
    { replyTo: '' }, { replyTo: 42 }, { replyTo: null }, { replyTo: ' ' }, { replyTo: {} },
    { replyToMessageId: '' }, { replyToMessageId: false }, { replyToMessageId: 'source\n' },
    { replyTo: 'other', replyToMessageId: 'source' }, { replyTo: '', replyToMessageId: 'source' },
    { replyTo: 'source', account: '' }, { replyTo: 'source', conversationId: ' ' },
  ];
  for (const bad of invalid) {
    const route = { ...base, ...bad };
    await expect(send(w, 'invalid', route)).rejects.toThrow(/reply|quote/i);
    expect((await host.exchange({ type: 'deliver', operationId: 'invalid', route, message })).error?.code).toBe('invalid_frame');
  }
  for (const flag of ['--manual-reply', '--if-unanswered']) {
    await expect(send(w, 'no-source', base, [flag])).rejects.toThrow(/quote/);
    await expect(send(w, 'other', { ...quote, channel: 'fake' }, [flag])).rejects.toThrow(/open-lark/);
    await expect(send(w, 'edit', quote, [flag, '--update'])).rejects.toThrow(/update/);
    const options = flag === '--manual-reply' ? { manualReply: true } : { ifUnanswered: true };
    for (const route of [base, { ...quote, channel: 'fake' }]) {
      await expect(host.deliver({ operationId: 'invalid', route, message, ...options })).rejects.toMatchObject({ code: 'invalid_frame' });
    }
    expect((await host.exchange({ type: 'deliver.update', operationId: 'edit', providerMessageId: 'target', sequence: 1, route: quote, message, ...options })).error?.code).toBe('invalid_frame');
  }
  await expect(send(w, 'both', quote, ['--if-unanswered', '--manual-reply'])).rejects.toThrow(/mutually exclusive/);
  await expect(host.deliver({ operationId: 'both', route: quote, message, manualReply: true, ifUnanswered: true })).rejects.toMatchObject({ code: 'invalid_frame' });
  await expect(host.deliver({ operationId: 'wrong', route: { ...legacy, account: 'other' }, message })).rejects.toMatchObject({ code: 'unknown_channel' });
  await expect(host.deliver({ operationId: 'wrong', route: { ...legacy, conversationId: 'other' }, message })).rejects.toMatchObject({ code: 'route_not_allowed' });
  expect(channel.sent).toEqual([]);
  expect(w.chat.sent).toEqual([]);
  expect(w.gw.records.allInFlight()).toEqual([]);
});

it.each([
  ['auto', 'unverified'], ['auto', 'checked'],
  ['--if-unanswered', 'unverified'], ['--if-unanswered', 'checked'],
] as const)('delivers once through the built CLI with %s and preserves %s through dedup, restart and explain', async (mode, replyCheck) => {
  const { w, host, channel } = await start(provider(replyCheck));
  if (mode === 'auto') {
    await channel.inject({ id: 'source' });
    await host.inboundReceipt('backend:alpha', 1, [auto]);
  }
  const route = mode === 'auto' ? legacy : quote;
  const flags = mode === 'auto' ? [] : [mode];
  const write = vi.spyOn(channel, 'send');
  const child = spawn(process.execPath, [
    join(import.meta.dirname, '../dist/cli.js'), 'send', '--socket', w.config.socketPath,
    '--operation-id', 'demo-1', '--route', JSON.stringify(route), '--file', '-', ...flags,
  ], { env: { HOME: w.dir, NODE_NO_WARNINGS: '1', NODE_DISABLE_COMPILE_CACHE: '1' } });
  let out = '';
  let err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  child.stdin.end(JSON.stringify(message));
  expect(await once(child, 'close'), err).toEqual([0, null]);
  const value = JSON.parse(out);
  expect(check(DeliverResult, value)).toBe(true);
  expect(value).toEqual({
    operationId: 'demo-1', sessionKey: 'host:aio-send', route: quote, status: 'delivered',
    attempts: 1, replyCheck, providerMessageId: 'm1', duplicate: false,
  });
  const advice = replyCheck === 'unverified' ? /delivered.*could not be verified.*do not resend/i : /delivered.*checked/i;
  expect(err).toMatch(advice);
  expect(out + err).not.toContain(message.text);
  expect(await host.deliver({ operationId: 'demo-1', route: legacy, message, manualReply: true })).toEqual({ ...value, duplicate: true });
  expect(write).toHaveBeenCalledExactlyOnceWith(quote, message, { operationId: 'host:demo-1', ifUnanswered: true });
  expect(channel.sent).toHaveLength(1);
  const original = await expectRecorded(w, value);
  await w.stop();

  const nextChannel = provider();
  const resend = vi.spyOn(nextChannel, 'send');
  const next = await start(nextChannel, w.dir);
  const duplicate = await send(next.w, 'demo-1', route, flags, 'replacement');
  expect(duplicate.code).toBe(0);
  expect(JSON.parse(duplicate.out)).toEqual({ ...value, duplicate: true });
  expect(duplicate.err).toMatch(/previously delivered/i);
  expect(duplicate.err).toMatch(advice);
  expect(await expectRecorded(next.w, value)).toEqual(original);
  expect(resend).not.toHaveBeenCalled();
});

it('keeps malformed private message input out of CLI errors', async () => {
  const { w, channel } = await start();
  const file = join(w.dir, 'message.json');
  writeFileSync(file, message.text, { flag: 'wx', mode: 0o600 });
  await expect(cli(['send', '--socket', w.config.socketPath, '--operation-id', 'bad', '--route', JSON.stringify(legacy), '--file', file]))
    .rejects.toThrow(/^the message is not valid JSON$/);
  expect(channel.sent).toEqual([]);
});

it('refuses a missing adapter capability and an older daemon without downgrading a checked quote', async () => {
  const { w, host, channel } = await start(Object.assign(provider(), { supportsReplyCheck: false }));
  await channel.inject({ id: 'source' });
  await host.inboundReceipt('backend:alpha', 1, [auto]);
  await expect(send(w, 'old', legacy)).rejects.toMatchObject({ code: 'unsupported' });
  await expect(send(w, 'explicit', { ...base, replyTo: 'other' }, ['--if-unanswered'])).rejects.toMatchObject({ code: 'unsupported' });
  const hello = LocalClient.prototype.hello;
  const older = vi.spyOn(LocalClient.prototype, 'hello').mockImplementation(async function (this: LocalClient, options) {
    return { ...await hello.call(this, options), features: [] };
  });
  try {
    const result = await send(w, 'older', legacy, ['--if-unanswered']);
    expect(result.code).toBe(69);
    expect(result.err).toMatch(/upgrade/i);
  } finally {
    older.mockRestore();
  }
  expect(channel.sent).toEqual([]);
  expect(w.gw.records.allInFlight()).toEqual([]);
});

it.each([
  ['skipped', Object.assign(new Error('private provider detail'), { retryable: false, replyCheck: 'already_replied' })],
  ['rejected', Object.assign(new Error('private provider detail'), { retryable: false })],
  ['unknown', new Error('already_replied')],
] as const)('settles a legacy auto quote as %s without a fallback write or repeat after restart', async (status, error) => {
  const { w, host, channel } = await start();
  await channel.inject({ id: 'source' });
  await host.inboundReceipt('backend:alpha', 1, [auto]);
  const attempt = vi.spyOn(channel, 'send').mockRejectedValueOnce(error);
  const id = 'demo-2';
  const result = await send(w, id, legacy);
  const value = JSON.parse(result.out);
  expect(check(DeliverResult, value)).toBe(true);
  expect(value).toEqual({
    route: quote, sessionKey: 'host:aio-send', operationId: id, status, attempts: 1, duplicate: false,
    ...(status === 'skipped' ? { replyCheck: 'already_replied' } : { error: 'quoted reply delivery failed' }),
  });
  expect(result.code).toBe(status === 'skipped' ? 0 : 1);
  if (status === 'skipped') {
    expect(result.err).toMatch(/skipped.*already replied.*do not resend/i);
    await expect(host.deliverUpdate({ operationId: id, providerMessageId: 'target', route: quote, message, sequence: 1, final: true }))
      .rejects.toMatchObject({ code: 'invalid_frame' });
  } else {
    expect(result.err).not.toMatch(/skipped|delivered|unverified/i);
    if (status === 'unknown') expect(result.err).toMatch(/uncertain/i);
  }
  const duplicate = await send(w, id, quote, ['--manual-reply'], 'replacement');
  expect(JSON.parse(duplicate.out)).toEqual({ ...value, duplicate: true });
  expect(duplicate.code).toBe(result.code);
  if (status === 'skipped') expect(duplicate.err).toMatch(/original result.*skipped/i);
  expect(attempt).toHaveBeenCalledExactlyOnceWith(quote, message, { operationId: 'host:' + id, ifUnanswered: true });
  expect(channel.sent).toEqual([]);
  expect((await host.noticesRead({ all: true })).notices).toEqual([]);
  const original = await expectRecorded(w, value);
  expect(JSON.stringify([result, duplicate, original])).not.toMatch(/Example reply|private provider detail|replacement/);
  await w.stop();

  const nextChannel = provider();
  const resend = vi.spyOn(nextChannel, 'send');
  const next = await start(nextChannel, w.dir);
  const again = await send(next.w, id, legacy);
  expect(JSON.parse(again.out)).toEqual({ ...value, duplicate: true });
  expect(again.code).toBe(result.code);
  expect(await expectRecorded(next.w, value)).toEqual(original);
  expect(resend).not.toHaveBeenCalled();
});

it('joins concurrent auto quotes before a second decision and sends only the original reply', async () => {
  const { w, host, channel } = await start(provider('unverified'));
  await channel.inject({ id: 'source' });
  await host.inboundReceipt('backend:alpha', 1, [auto]);
  const policy = vi.spyOn(w.gw.ioItems, 'hasReplyPolicy');
  const write = vi.spyOn(channel, 'send');
  const frame = { v: 1, type: 'deliver', id: 'one', operationId: 'same', route: legacy, message } as const;
  const [first, second] = await Promise.all([
    w.gw.deliver('sender', frame),
    w.gw.deliver('sender', { ...frame, id: 'two', route: quote, message: { text: 'replacement' } }),
  ]);
  const delivered = { status: 'delivered', replyCheck: 'unverified', providerMessageId: 'm1' };
  expect(first).toMatchObject({ ok: true, value: { ...delivered, duplicate: false } });
  expect(second).toMatchObject({ ok: true, value: { ...delivered, duplicate: true } });
  expect(policy).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledExactlyOnceWith(quote, message, { operationId: 'host:same', ifUnanswered: true });
  expect(channel.sent).toHaveLength(1);
});

it('recovers the original marker after restart, with no receipt lookup or downgrade', async () => {
  const { w, channel } = await start();
  let inFlight: InFlightDelivery | undefined;
  const write = channel.send.bind(channel);
  channel.send = async (route, msg, op) => {
    inFlight = w.gw.records.inFlight(op.operationId);
    return write(route, msg, op);
  };
  await send(w, 'first', legacy, ['--if-unanswered']);
  expect(inFlight).toMatchObject({ route: quote, ifUnanswered: true, msg: message });
  expect(inFlight).not.toHaveProperty('preview');
  // A crash leaves a marked operation with no settlement.
  const mark = w.gw.records.begin.bind(w.gw.records);
  mark({ ...inFlight!, operationId: 'host:interrupted' });
  await w.stop();
  const next = await start(provider('unverified'), w.dir);
  expect(next.channel.sent.map(r => r.op)).toEqual([{ operationId: 'host:interrupted', ifUnanswered: true, replay: true }]);
  expect(next.w.gw.records.get('host:interrupted')).toMatchObject({ status: 'delivered', attempts: 2, replyCheck: 'unverified' });
  expect(await next.host.explain('host:interrupted')).toMatchObject({ result: 'delivered', replyCheck: 'unverified', providerMessageId: 'm1' });
  next.w.gw.records.begin({ ...inFlight!, operationId: 'host:unsupported', preview: message.text });
  await next.w.stop();
  const unsupported = await start(Object.assign(provider(), { supportsReplyCheck: false }), w.dir);
  expect(unsupported.channel.sent).toEqual([]);
  expect(unsupported.w.gw.records.get('host:unsupported')).toMatchObject({ status: 'unknown' });
  expect(JSON.stringify(await unsupported.host.noticesRead({ all: true }))).not.toContain(message.text);
});
