import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { fakeEnvelope } from '@agents-io/testkit';
import { LocalClient } from '@agents-io/kernel';
import type { InboundRoutingRecord, IoItemRecord } from '@agents-io/protocol';
import { daemon, until, type World } from './helpers.js';
import { cli } from './cli-helpers.js';

const raw = {
  backends: { alpha: {}, beta: {} },
  bindings: [{ id: 'inbound', match: { channel: 'fake' }, on: 'host', to: 'alpha' }],
};
const consumer = 'backend:alpha';
const personal: InboundRoutingRecord = {
  sourceKey: 'lark/account-A/chat-1/msg-42', sourceRef: 'msg-42', site: 'home',
  personalInbox: true, handler: 'company/role-A', attention: 'reference',
  replyPolicy: 'notify_only', policyVersion: 'fixture-v1', reason: 'Direct daily report',
  operationId: 'msg-42/personal', action: 'retain', status: 'pending',
};
const role: InboundRoutingRecord = {
  ...personal, site: 'company', personalInbox: false, operationId: 'msg-42/role-A', action: 'role', status: 'queued',
};

async function inject(w: World, n = 1, text = 'Daily report updated. No reply needed.') {
  await w.chat.inject({ id: 'msg-' + (41 + n), sender: { channelUserId: 'sender', evidence: 'platform_signed' }, text });
  await until(() => w.gw.hostQueue.head() === n);
  return w.gw.hostQueue.get(n)!.input.inputId;
}

async function ack(w: World, body?: string, extra: string[] = []) {
  const stdin = vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([Buffer.from(body ?? '')]) as typeof process.stdin);
  try {
    return await cli(['ack', '--socket', w.config.socketPath, '--consumer', consumer, '1',
      ...(body === undefined ? [] : ['--file', '-']), ...extra, '--json']);
  } finally {
    stdin.mockRestore();
  }
}

it('joins repeated and concurrent receipts on the original owner row across restart', async () => {
  const w = await daemon({ raw });
  const h = await w.host();
  const inputId = await inject(w);
  const originalId = 'in:' + inputId;
  const before = (await h.itemsList()).items.find(i => i.id === originalId)!;
  expect(before).not.toHaveProperty('routing');
  const live: IoItemRecord[] = [];
  const off = w.gw.onItemChange(w.gw.localOrigin(''), item => live.push(item));
  expect(await h.inboundReceipt(consumer, 1, [personal])).toEqual({ recorded: true, inputId });
  expect(w.gw.hostQueue.cursor(consumer)).toBe(0);
  await h.inboundReceipt(consumer, 1, [personal]);
  expect(live).toHaveLength(1);
  const success = { ...personal, status: 'delivered' as const, receiptRef: 'saved' };
  const other = await w.host();
  await Promise.all([h.inboundReceipt(consumer, 1, [success]), other.inboundReceipt(consumer, 1, [role])]);
  await Promise.all([other.inboundReceipt(consumer, 1, [personal, role]), h.inboundReceipt(consumer, 1, [success])]);
  const expected = { ...before, routing: [success, role] };
  expect(live).toHaveLength(3);
  expect(live.at(-1)).toEqual(expected);
  expect(live.every(i => i.id === originalId && i.body === undefined)).toBe(true);
  expect((await h.itemsList({ personalInbox: true })).items).toEqual([expected]);
  expect(w.chat.sent).toEqual([]);
  off();
  await w.stop();
  const next = await daemon({ raw, dir: w.dir });
  const host = await next.host();
  expect((await host.itemsList({ personalInbox: true })).items).toEqual([expected]);
  await host.inboundReceipt(consumer, 1, [{ ...success, status: 'handled' }, success]);
  expect((await host.itemsList({ originalId })).items[0]?.routing?.[0]?.status).toBe('handled');
  expect(next.gw.hostQueue.cursor(consumer)).toBe(0);
});

it('requires the host token, validates the entire batch and binds the consumer and cursor', async () => {
  const w = await daemon({ raw });
  const inputId = await inject(w);
  const frame = { type: 'inbound.receipt', consumer, cursor: 1, routing: [personal] };
  expect((await (await w.client()).exchange(frame)).error?.code).toBe('unauthorized');
  for (const access of ['read', 'readwrite'] as const) {
    const { c } = await w.backend('alpha', { access });
    expect((await c.exchange(frame)).error?.code).toBe('forbidden');
  }
  const h = await w.host();
  for (const change of [{ inputId }, { cursor: 0 }, { routing: [] }, { routing: Array(17).fill(personal) },
    ...[{ status: 'ok' }, { handler: 1 }, { prompt: 'x' }, { personalInbox: 1 }, { reason: 'x'.repeat(1025) },
      { operationId: ' ' }].map(bad => ({ routing: [personal, { ...role, ...bad }] }))]) {
    expect((await h.exchange({ ...frame, ...change })).error?.code).toBe('invalid_frame');
  }
  await expect(h.inboundReceipt('backend:beta', 1, [personal])).rejects.toMatchObject({ code: 'forbidden' });
  await expect(h.inboundReceipt('other', 1, [personal])).rejects.toMatchObject({ code: 'unknown_backend' });
  await expect(h.inboundReceipt(consumer, 2, [personal])).rejects.toMatchObject({ code: 'not_found' });
  await expect(h.inboundReceipt(consumer, 1, [personal, { ...personal, action: 'other' }])).rejects.toMatchObject({ code: 'bad_request' });
  const large = Array.from({ length: 16 }, (_, i) => ({ ...personal, operationId: String(i), reason: 'x'.repeat(1024) }));
  await expect(h.inboundReceipt(consumer, 1, large)).rejects.toMatchObject({ code: 'too_large' });
  expect((await h.itemsList({ personalInbox: true })).items).toEqual([]);
  expect(w.gw.hostQueue.cursor(consumer)).toBe(0);
});

it('uses the CLI receipt before ack and fails closed for malformed, missing and pruned sources', async () => {
  const w = await daemon({ raw });
  const inputId = await inject(w);
  const payload = JSON.stringify({ routing: [personal] });
  for (const body of ['{', '{}', JSON.stringify({ routing: [personal], inputId }), ' '.repeat(65537)]) {
    await expect(ack(w, body)).rejects.toThrow(/receipt|routing/);
  }
  await expect(ack(w, undefined, ['--record-only'])).rejects.toThrow(/requires --file/);
  const unsupported = vi.spyOn(LocalClient.prototype, 'inboundReceipt').mockResolvedValueOnce(undefined!);
  try {
    await expect(ack(w, payload)).rejects.toThrow(/did not confirm/);
    expect(w.gw.hostQueue.cursor(consumer)).toBe(0);
  } finally {
    unsupported.mockRestore();
  }
  const only = await ack(w, payload, ['--record-only']);
  expect(only.code, only.err).toBe(0);
  expect(JSON.parse(only.out)).toEqual({ recorded: true, inputId });
  expect(w.gw.hostQueue.cursor(consumer)).toBe(0);
  const conflict = JSON.stringify({ routing: [{ ...personal, sourceKey: 'changed' }] });
  await expect(ack(w, conflict)).rejects.toMatchObject({ code: 'bad_request' });
  expect(w.gw.hostQueue.cursor(consumer)).toBe(0);
  const done = await ack(w, JSON.stringify({ routing: [role] }));
  expect(done.code, done.err).toBe(0);
  expect(JSON.parse(done.out)).toEqual({ consumer, acked: 1 });
  const h = await w.host();
  w.gw.hostQueue.db.exec('UPDATE host_inbound SET at = 0');
  expect(w.gw.hostQueue.prune()).toBe(1);
  await expect(ack(w, payload)).rejects.toMatchObject({ code: 'not_found' });
  const after = (await h.itemsList({ originalId: 'in:' + inputId })).items[0]!;
  expect(after.routing).toEqual([personal, role]);
  expect(after).not.toHaveProperty('body');
  w.gw.router.explanationDb.exec('DELETE FROM router_explain');
  expect((await h.itemsList({ personalInbox: true })).items).toEqual([]);
});

it('paginates personal items and long owner originals without exposing them to sessions', async () => {
  const w = await daemon({ raw });
  const h = await w.host();
  const text = '文'.repeat(49151) + '🚲\nBearer synthetic-private-value';
  const originalId = 'in:' + await inject(w, 1, text);
  await inject(w, 2);
  await inject(w, 3);
  for (const n of [1, 2, 3]) await h.inboundReceipt(consumer, n, [{ ...personal, personalInbox: n !== 2 }]);
  const first = await h.itemsList({ personalInbox: true, limit: 1 });
  const last = await h.itemsList({ personalInbox: true, cursor: first.nextCursor, limit: 1 });
  expect(first.hasMore).toBe(true);
  expect(last.hasMore).toBe(false);
  expect([...first.items, ...last.items].map(i => i.id).sort()).toEqual([originalId, 'in:' + w.gw.hostQueue.get(3)!.input.inputId].sort());
  expect((await h.itemsList({ personalInbox: true, addressee: 'host:beta' })).items).toEqual([]);
  const page = (await h.itemsList({ originalId })).items[0]!;
  expect(page.bodyNext).toBe(49151);
  const next = (await h.itemsList({ originalId, bodyOffset: page.bodyNext })).items[0]!;
  expect(page.body! + next.body).toBe(text.replace('synthetic-private-value', '[redacted]'));
  expect(next.routing).toEqual([personal]);
  const result = await cli(['items', '--original', originalId, '--personal-inbox', '--json', '--socket', w.config.socketPath]);
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(result.out).items[0].body === page.body! + next.body).toBe(true);
  await h.createSession({ sessionKey: 's:reader' });
  const token = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey: 's:reader', agent: 'default', machineId: null, bid: null }).token;
  const session = await LocalClient.connect(w.config.socketPath, { token });
  try {
    await expect(session.itemsList({ originalId })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(session.itemsList({ personalInbox: true })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(session.inboundReceipt(consumer, 1, [personal])).rejects.toBeDefined();
  } finally {
    session.close();
  }
  expect(w.gw.hostQueue.cursor(consumer)).toBe(0);
});

it('keeps each site local for a replay under two aliases, without turns, notices or sends', async () => {
  const records = [];
  for (const [alias, record] of [['local-A', personal], ['remote-A', role]] as const) {
    const w = await daemon({ raw });
    const h = await w.host();
    const input = fakeEnvelope({
      id: 'msg-42', account: alias, conversation: { id: 'chat-1', kind: 'dm' },
      text: '日报已更新，无需回复。',
    });
    await w.gw.ingress.accept(input);
    const result = await h.inboundReceipt(consumer, 1, [record]);
    await w.gw.ingress.accept(input);
    await h.inboundReceipt(consumer, 1, [record]);
    expect(w.gw.hostQueue.head()).toBe(1);
    const items = (await h.itemsList({ kind: 'channel_message' })).items;
    expect(items).toMatchObject([{ id: 'in:' + result.inputId, from: { account: alias }, routing: [record] }]);
    records.push(...items[0]!.routing!);
    expect((await h.noticesRead({ all: true })).notices).toHaveLength(0);
    expect(w.harness.sessions).toHaveLength(0);
    expect(w.chat.sent).toHaveLength(0);
    await w.stop();
  }
  expect(records).toEqual([personal, role]);
});

it('keeps a webhook visible only to the owner with a receipt, and refuses a pruned explanation', async () => {
  const w = await daemon({ raw });
  const h = await w.host();
  await w.chat.inject({ id: 'hook', source: { kind: 'webhook', webhook: 'report' }, text: 'Report available' });
  const { inputId } = await h.inboundReceipt(consumer, 1, [personal]);
  expect((await h.itemsList({ originalId: 'in:' + inputId })).items).toMatchObject([
    { kind: 'webhook', routing: [personal], body: 'Report available' },
  ]);
  const page = w.gw.router.explanationDb;
  const explanation = w.gw.router.explain(inputId)!;
  w.gw.router.record({ ...explanation, matched: [...explanation.matched, {
    on: 'context', sessionKey: 's:viewer', bindingId: 'context', source: 'config',
  }] });
  const scoped = w.gw.ioItems.listOfSession('s:viewer');
  expect(scoped).toMatchObject({ ok: true, value: { items: [{ inputId }] } });
  if (scoped.ok) {
    expect(scoped.value.items[0]).not.toHaveProperty('routing');
    expect(scoped.value.items[0]).not.toHaveProperty('hasBody');
    expect(scoped.value.items[0]).not.toHaveProperty('body');
  }
  expect((await h.itemsList({ personalInbox: true })).items).toHaveLength(1);
  page.exec('DELETE FROM router_explain');
  await expect(ack(w, JSON.stringify({ routing: [personal] }))).rejects.toMatchObject({ code: 'not_found' });
  expect(w.gw.hostQueue.cursor(consumer)).toBe(0);
});

it('rejects an ignored database write and keeps the plain ack path intact', async () => {
  const w = await daemon({ raw });
  await inject(w);
  w.gw.router.explanationDb.exec(`
    CREATE TEMP TRIGGER refuse_receipt BEFORE UPDATE OF routing ON router_explain
    BEGIN SELECT RAISE(IGNORE); END
  `);
  await expect(ack(w, JSON.stringify({ routing: [personal] }))).rejects.toMatchObject({ code: 'internal' });
  expect(w.gw.hostQueue.cursor(consumer)).toBe(0);
  const plain = await ack(w);
  expect(plain.code, plain.err).toBe(0);
  expect(JSON.parse(plain.out)).toEqual({ consumer, acked: 1 });
});

it('shows a file-only original and distinguishes empty content from a missing source', async () => {
  const w = await daemon({ raw });
  const h = await w.host();
  await w.chat.inject({ id: 'attachment', content: [
    { type: 'file', name: '记录 1.pdf', mime: 'application/pdf', ref: 'blob:private' },
  ] });
  await w.chat.inject({ id: 'empty', content: [] });
  await w.chat.inject({ id: 'plain', content: [
    { type: 'text', text: ' first\n' }, { type: 'text', text: '' }, { type: 'text', text: 'last ' },
  ] });
  await until(() => w.gw.hostQueue.head() === 3);
  for (const [index, body] of ['[file] 记录 1.pdf', '', ' first\n\n\nlast '].entries()) {
    const originalId = 'in:' + w.gw.hostQueue.get(index + 1)!.input.inputId;
    expect((await h.itemsList({ originalId })).items).toMatchObject([{ hasBody: true, body }]);
  }
  expect(w.chat.sent).toEqual([]);
});

it('pages mixed originals in source order with redaction and no private block metadata', async () => {
  const w = await daemon({ raw });
  const h = await w.host();
  // The page boundary falls inside the credential in the quoted text.
  const prefix = '文'.repeat(49132);
  await w.chat.inject({ id: 'mixed', content: [
    { type: 'text', text: prefix },
    { type: 'quote', text: 'Bearer private-value\nquoted', declared: 'owner', fromMessageId: 'private-id' },
    { type: 'image', name: 'diagram.png', ref: 'sha256:private', mime: 'image/png' },
    { type: 'audio', name: 'talk.wav', ref: 'private-audio', mime: 'audio/wav' },
    { type: 'transcript', speaker: 'private-name', text: 'spoken token=private', startMs: 0, endMs: 1, stable: true },
    { type: 'ref', title: 'Notes', uri: 'https://example.invalid/private' },
    { type: 'event', name: 'doc.changed', data: { hidden: 'private-data' } },
    { type: 'image', ref: 'private-image', mime: 'image/png' },
    { type: 'file', name: 'private-file', ref: 'private-file', mime: 'text/plain' },
    { type: 'file', name: '../private/path', ref: 'blob:private', mime: 'text/plain' },
    { type: 'ref', title: 'https://example.invalid/hidden', uri: 'urn:private' },
    { type: 'event', name: 'Bearer private-value', data: {} },
    { type: 'text', text: 'end' },
  ] });
  await until(() => w.gw.hostQueue.head() === 1);
  const { inputId } = await h.inboundReceipt(consumer, 1, [personal]);
  const originalId = 'in:' + inputId;
  const first = (await h.itemsList({ originalId })).items[0]!;
  expect(first.bodyNext).toBe(49152);
  const second = (await h.itemsList({ originalId, bodyOffset: first.bodyNext })).items[0]!;
  expect(second.bodyNext).toBeUndefined();
  expect(first.body! + second.body).toBe([
    prefix, '[quote] Bearer [redacted]\nquoted', '[image] diagram.png', '[audio] talk.wav',
    '[transcript] spoken token=[redacted]', '[ref] Notes', '[event] doc.changed',
    '[image]', '[file]', '[file]', '[ref]', '[event]', 'end',
  ].join('\n'));
  expect((await h.itemsList()).items[0]).not.toHaveProperty('body');
  expect(w.gw.hostQueue.cursor(consumer)).toBe(0);
  await h.itemsList({ originalId });
  await ack(w);
  w.gw.hostQueue.db.exec('UPDATE host_inbound SET at = 0');
  expect(w.gw.hostQueue.prune()).toBe(1);
  const late = (await h.itemsList({ originalId, bodyOffset: first.bodyNext })).items[0]!;
  expect(late).not.toHaveProperty('body');
  expect(late).not.toHaveProperty('bodyNext');
});
