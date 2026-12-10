import { utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBlobRef } from '@agents-io/session';
import type { Origin } from '@agents-io/protocol';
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
});
