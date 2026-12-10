import { existsSync } from 'node:fs';
import { utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBlobRef } from '@agents-io/session';
import { PROTOCOL_VERSION, type InputRecord, type Origin } from '@agents-io/protocol';
import type { FakeTurnScript } from '@agents-io/testkit';
import { daemon, until, type World } from './helpers.js';

/*
 * Retention of the shared blob store (packages/kernel/src/blob-retention.ts): a session put away takes its inputs'
 * media with it, unless a session that is not archived references the same bytes; unused media age out, and the
 * least recently used go while the store holds too much; what a live session references always stays.
 */

const OWNER: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
const script: FakeTurnScript = async (t) => {
  t.emit({ t: 'text.snapshot', text: 'seen', final: true }, { audience: 'answer' });
};
const raw = (blobs: Record<string, unknown> = {}) => ({
  harnesses: { cc: { use: 'claude-code' } },
  agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [] } } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
  blobs,
});
const image = (ref: string) => ({ type: 'image' as const, ref, mime: 'image/jpeg' });
const has = async (w: World, ref: string) => (await w.gw.blobs.stat(ref)) !== undefined;
const ageOf = async (w: World, ref: string, ms: number) => {
  const hex = parseBlobRef(ref)!;
  const at = new Date(Date.now() - ms);
  await utimes(join(w.config.blobs.dir, hex.slice(0, 2), `${hex}.json`), at, at);
};

/** Whether the blob's file is still in the store's directory (readable after the daemon stopped). */
const onDisk = (w: World, ref: string) => {
  const hex = parseBlobRef(ref)!;
  return existsSync(join(w.config.blobs.dir, hex.slice(0, 2), `${hex}.json`));
};
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sends `content` in chat conversation `conv` and answers the session it went to once its turn ended. */
async function send(w: World, conv: string, id: string, content: Parameters<World['chat']['inject']>[0]['content']): Promise<string> {
  const { inputId } = await w.chat.inject({ id, sender: alice, conversation: { id: conv, kind: 'dm' }, content });
  const admitted = (key: string) => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'input.admitted' && e.body.inputId === inputId);
  const key = await until(() => w.gw.sessions().find((s) => admitted(s.sessionKey))?.sessionKey);
  await until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle' && w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
  return key;
}

describe('blob retention', () => {
  it('a session put away takes the media of its inputs with it, but not bytes a live session also has; the rest stays #MD-2', async () => {
    const w = await daemon({ raw: raw(), script, gateway: { blobRetention: { putAwayDelayMs: 0, sweepEveryMs: 0 } } });
    const mine = await w.gw.blobs.put(Buffer.from('a photo only the first chat has'), { mime: 'image/jpeg' });
    const shared = await w.gw.blobs.put(Buffer.from('a photo both chats have'), { mime: 'image/jpeg' });
    const theirs = await w.gw.blobs.put(Buffer.from('a photo of the second chat'), { mime: 'image/jpeg' });
    const k1 = await send(w, 'c1', 'm1', [{ type: 'text', text: 'look' }, image(mine), image(shared)]);
    const k2 = await send(w, 'c2', 'm2', [{ type: 'text', text: 'look too' }, image(shared), image(theirs)]);
    expect(k1).not.toBe(k2);

    expect(w.gw.archiveSession(k1, true, OWNER)).toMatchObject({ ok: true });
    await until(async () => !(await has(w, mine)));
    expect([await has(w, shared), await has(w, theirs)]).toEqual([true, true]);

    // Put away too, the second takes the rest of its own.
    expect(w.gw.archiveSession(k2, true, OWNER)).toMatchObject({ ok: true });
    await until(async () => !(await has(w, theirs)) && !(await has(w, shared)));
    await w.stop();
  });

  it('the sweep ages out what no live session references, and trims by size the least recently used, never what a live session references #MD-2', async () => {
    const w = await daemon({ raw: raw({ keepDays: 7, keepBytes: 64 }), script, gateway: { blobRetention: { sweepEveryMs: 0 } } });
    const live = await w.gw.blobs.put(Buffer.from('a photo a live chat has, old'), { mime: 'image/jpeg' });
    await send(w, 'c1', 'm1', [{ type: 'text', text: 'look' }, image(live)]);
    const stale = await w.gw.blobs.put(Buffer.from('nobody has this one any more'), { mime: 'image/jpeg' });
    const older = await w.gw.blobs.put(Buffer.from('a lot of bytes '.repeat(8)), { mime: 'image/jpeg' });
    const newer = await w.gw.blobs.put(Buffer.from('a few bytes'), { mime: 'image/jpeg' });
    const fresh = await w.gw.blobs.put(Buffer.from('put a moment ago'), { mime: 'image/jpeg' });
    const day = 86_400_000;
    await ageOf(w, live, 90 * day);
    await ageOf(w, stale, 8 * day);
    await ageOf(w, older, 3 * day);
    await ageOf(w, newer, 2 * day);

    const r = await w.gw.blobRetention.sweep();
    expect(r.removed).toBe(2);
    expect(await has(w, stale)).toBe(false); // unused for longer than keepDays
    expect(await has(w, older)).toBe(false); // the least recently used while over keepBytes
    expect(await has(w, live)).toBe(true); // a live session has it, however old
    expect(await has(w, newer)).toBe(true);
    expect(await has(w, fresh)).toBe(true); // used within the hour: never for size
    await w.stop();
  });

  it('a session put back before its put-away runs keeps every medium of its inputs: by the owner, and by a new message to it #MD-2', async () => {
    const w = await daemon({ raw: raw(), script, gateway: { blobRetention: { putAwayDelayMs: 50, sweepEveryMs: 0 } } });
    const photo = await w.gw.blobs.put(Buffer.from('a photo of a chat put back'), { mime: 'image/jpeg' });
    const k = await send(w, 'c1', 'm1', [{ type: 'text', text: 'look' }, image(photo)]);

    // Put back by the owner.
    expect(w.gw.archiveSession(k, true, OWNER)).toMatchObject({ ok: true, value: { archived: true } });
    expect(w.gw.archiveSession(k, false, OWNER)).toMatchObject({ ok: true, value: { archived: false } });
    await settle(200);
    expect(await w.gw.blobRetention.removeInputsOf(k)).toEqual({ removed: 0, bytes: 0 });
    expect(await has(w, photo)).toBe(true);

    // Put back by a new message to it.
    expect(w.gw.archiveSession(k, true, OWNER)).toMatchObject({ ok: true, value: { archived: true } });
    expect(await send(w, 'c1', 'm2', [{ type: 'text', text: 'again' }])).toBe(k);
    const archivedNow = () => w.gw.hub.log.read(k, 0).filter((e) => e.body.t === 'session.archived').at(-1)?.body;
    await until(() => archivedNow()?.t === 'session.archived' && archivedNow()?.archived === false);
    await settle(200);
    expect(await has(w, photo)).toBe(true);
    await w.stop();
  });

  it('a sweep or put-away that meets the daemon stopping removes nothing, not even what a live session holds and is old #MD-2', async () => {
    const w = await daemon({ raw: raw({ keepDays: 7 }), script, gateway: { blobRetention: { putAwayDelayMs: 3_600_000, sweepEveryMs: 0 } } });
    const old = await w.gw.blobs.put(Buffer.from('an old photo a live chat has'), { mime: 'image/jpeg' });
    const shared = await w.gw.blobs.put(Buffer.from('a photo two chats have'), { mime: 'image/jpeg' });
    await send(w, 'c1', 'm1', [{ type: 'text', text: 'look' }, image(old), image(shared)]);
    const k2 = await send(w, 'c2', 'm2', [{ type: 'text', text: 'look too' }, image(shared)]);
    expect(w.gw.archiveSession(k2, true, OWNER)).toMatchObject({ ok: true });
    await ageOf(w, old, 90 * 86_400_000);

    const swept = w.gw.blobRetention.sweep();
    const removing = w.gw.blobRetention.removeInputsOf(k2).catch(() => ({ removed: 0, bytes: 0 }));
    const stopped = w.gw.stop();
    expect((await swept).removed).toBe(0);
    expect((await removing).removed).toBe(0);
    await stopped;
    expect([onDisk(w, old), onDisk(w, shared)]).toEqual([true, true]);
    await w.stop();
  });

  it('what waits outside any session log keeps its media: host queue items, deferred items, blob grants and outbox deliveries in flight #MD-2', async () => {
    const w = await daemon({ raw: raw({ keepDays: 7, keepBytes: 1 }), script, gateway: { blobRetention: { sweepEveryMs: 0 } } });
    const put = (text: string) => w.gw.blobs.put(Buffer.from(text), { mime: 'image/jpeg' });
    const [queued, deferred, sent, loose] = await Promise.all([put('queued for a backend'), put('set aside for a backend'), put('being delivered'), put('nobody holds this')]);
    const item = (id: string, ref: string) => {
      const input: InputRecord = {
        inputId: `in-${id}`,
        origin: { kind: 'human', principal: { id: 'fake:alice' }, evidence: 'platform_signed', via: 'fake', adapter: 'fake' },
        content: [{ type: 'text', text: 'look' }, image(ref)],
        replyRoute: null,
        source: { kind: 'channel' },
        channelContext: {},
      } as InputRecord;
      return {
        channelRef: `channel:fake/${id}`,
        account: 'default',
        bindingId: 'to-alpha',
        to: 'alpha',
        input,
        envelope: { v: PROTOCOL_VERSION, id, channel: 'fake', account: 'default', conversation: { id: 'c9', kind: 'dm' as const }, sender: { channelUserId: 'alice', evidence: 'platform_signed' as const }, content: input.content, replyRoute: null, context: {}, sentAt: Date.now() },
        receivedAt: Date.now(),
      };
    };
    w.gw.hostQueue.append(item('q1', queued) as Parameters<typeof w.gw.hostQueue.append>[0]);
    w.gw.hostQueue.defer(item('d1', deferred) as Parameters<typeof w.gw.hostQueue.defer>[0]);
    w.gw.records.begin({ operationId: 'op-1', sessionKey: 'nowhere', route: { channel: 'fake', account: 'default', conversationId: 'c9' }, msg: { text: 'here', attachments: [{ ref: sent, mime: 'image/jpeg', name: 'a.jpg' }] }, attempts: 1, startedAt: Date.now() } as Parameters<typeof w.gw.records.begin>[0]);
    for (const ref of [queued, deferred, sent, loose]) await ageOf(w, ref, 90 * 86_400_000);

    const r = await w.gw.blobRetention.sweep();
    expect(r.removed).toBe(1);
    expect([await has(w, queued), await has(w, deferred), await has(w, sent), await has(w, loose)]).toEqual([true, true, true, false]);

    // The grant alone keeps it, while it lasts: the item read and gone, the backend may still read its media.
    w.gw.hostQueue.db.exec("DELETE FROM host_inbound WHERE channel_ref = 'channel:fake/q1'");
    expect(w.gw.hostQueue.heldBlobText()).toContain(queued);
    expect((await w.gw.blobRetention.sweep()).removed).toBe(0);
    w.gw.hostQueue.db.exec(`UPDATE host_blob_grants SET at = ${Date.now() - 31 * 86_400_000}`);
    expect((await w.gw.blobRetention.sweep()).removed).toBe(1);
    expect(await has(w, queued)).toBe(false);
    await w.stop();
  });
});
