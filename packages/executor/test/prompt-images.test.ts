import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { EXEC_BLOB_LIMITS, EXEC_HOST_FEATURES, type ExecBlobPut, type HarnessEvent, type ItemSummary } from '@agents-io/protocol';
import { FsBlobStore } from '@agents-io/session';
import { ExecutorHost } from '../../../harness/remote/src/host.js';
import { ExecutorBlobClient } from '../src/blobs.js';
import { ClaudeTranscriptParser } from '../src/observe/parse-claude.js';
import { CodexTranscriptParser } from '../src/observe/parse-codex.js';
import { tmp } from './helpers.js';

/*
 * HX-13: an image in a prompt typed in a terminal goes into the host's blob store (the executor
 * pushes it over the link, `blob.put`), and the prompt names it by ref in `content`, the block a
 * hosted input's image is: read back from the host's store, it is the image's bytes.
 */

/** A PNG larger than one push chunk, so the push takes several. */
function png(size = EXEC_BLOB_LIMITS.maxChunkBytes * 2 + 123): Buffer {
  const b = Buffer.alloc(size);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  for (let i = 8; i < size; i++) b[i] = (i * 31) % 251;
  return b;
}

/** The executor's blob client pushing to a real host (`ExecutorHost.handleBlobPut`) whose store is `FsBlobStore`. */
function pushToHost(features = [EXEC_HOST_FEATURES.blobPut]) {
  const dir = tmp('aio-prompt-img-');
  const store = new FsBlobStore({ dir: join(dir, 'host-blobs') });
  const host = ExecutorHost.of(new DatabaseSync(':memory:'), { putBlob: (bytes, meta) => store.put(bytes, meta) });
  const frames: ExecBlobPut[] = [];
  const client = new ExecutorBlobClient({
    blobsDir: join(dir, 'exec-blobs'),
    hasBlobsFeature: () => false,
    requestChunk: async () => {
      throw new Error('not used');
    },
    hasPutFeature: () => features.includes(EXEC_HOST_FEATURES.blobPut),
    sendPut: async (f) => {
      frames.push(f);
      return host.handleBlobPut('m_test', f);
    },
  });
  return { store, client, frames };
}

const userItem = (evs: HarnessEvent[]): ItemSummary => evs.flatMap((e) => (e.body.t === 'item.completed' && e.body.item.type === 'user_message' ? [e.body.item] : []))[0]!;

async function stored(store: FsBlobStore, ref: string): Promise<Buffer> {
  for (let i = 0; i < 100; i++) {
    const s = await store.stat(ref);
    if (s) return Buffer.from((await store.get(ref)).bytes);
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`${ref} never reached the host's store`);
}

describe('prompt images go to the host blob store (HX-13)', () => {
  it('Claude Code: a typed prompt with an inline base64 PNG names it by ref, and the host store holds its bytes #HX-13', async () => {
    const { store, client, frames } = pushToHost();
    const bytes = png();
    const p = new ClaudeTranscriptParser({ fileKey: 'fkimg001', now: () => 0, putBlob: (b, m) => client.put(b, m) });
    const evs = p.line({
      type: 'user',
      uuid: 'u-img1',
      promptId: 'pm-img1',
      timestamp: '2026-12-11T10:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'what is in this [Image #1]' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } }] },
    });
    const item = userItem(evs);
    const ref = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    expect(item.content).toEqual([{ type: 'image', ref, mime: 'image/png' }]);
    expect(item.media).toBeUndefined();
    expect(item.inputSummary).toBe('what is in this [Image #1]');
    // Never the bytes in the event itself.
    expect(JSON.stringify(evs)).not.toContain(bytes.subarray(0, 64).toString('base64'));
    expect((await stored(store, ref)).equals(bytes)).toBe(true);
    expect(frames.length).toBe(3);
    expect(frames.at(-1)!.eof).toBe(true);
  });

  it('Codex: an input_image given as a data URL is put in the store and named by ref #HX-13', async () => {
    const { store, client } = pushToHost();
    const bytes = png(4096);
    const p = new CodexTranscriptParser({ fileKey: 'fkimg002', now: () => 0, putBlob: (b, m) => client.put(b, m) });
    const evs = [
      ...p.line({ timestamp: '2026-12-11T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't-1' } }),
      ...p.line({
        timestamp: '2026-12-11T10:00:00.100Z',
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't-1', item: { type: 'UserMessage', id: 'um-1', content: [{ type: 'text', text: 'look' }, { type: 'input_image', image_url: `data:image/png;base64,${bytes.toString('base64')}` }] } },
      }),
    ];
    const item = userItem(evs);
    const ref = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    expect(item?.content).toEqual([{ type: 'image', ref, mime: 'image/png' }]);
    expect((await stored(store, ref)).equals(bytes)).toBe(true);
  });

  it('a host that takes no pushes, or no putBlob, keeps the image a reference; a push whose bytes do not hash to its ref is refused #HX-13', async () => {
    const bytes = png(2048);
    const none = pushToHost([]);
    const line = { type: 'user', uuid: 'u-img3', promptId: 'pm-img3', message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } }] } };
    const a = userItem(new ClaudeTranscriptParser({ fileKey: 'fkimg003', now: () => 0, putBlob: (b, m) => none.client.put(b, m) }).line(line));
    expect(a.content).toBeUndefined();
    expect(a.media).toEqual([{ kind: 'image', source: 'user', mime: 'image/png', bytes: Math.floor((bytes.toString('base64').length * 3) / 4) }]);
    const b = userItem(new ClaudeTranscriptParser({ fileKey: 'fkimg003', now: () => 0 }).line(line));
    expect(b.content).toBeUndefined();
    expect(b.media).toHaveLength(1);

    const store = new FsBlobStore({ dir: join(tmp('aio-prompt-img-'), 'blobs') });
    const host = ExecutorHost.of(new DatabaseSync(':memory:'), { putBlob: (x, meta) => store.put(x, meta) });
    const forged = `sha256:${'0'.repeat(64)}`;
    const ack = await host.handleBlobPut('m_test', { t: 'blob.put', reqId: 'r1', ref: forged, offset: 0, totalSize: bytes.length, mime: 'image/png', dataBase64: bytes.toString('base64'), eof: true });
    expect(ack.error?.code).toBe('bad_ref');
    expect(await store.stat(forged)).toBeUndefined();
  });
});
