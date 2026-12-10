import { mkdtemp, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BlobTooLargeError, FsBlobStore, parseBlobRef } from '../src/index.js';

const tmp = () => mkdtemp(join(tmpdir(), 'aio-blobs-'));
const bytes = (s: string) => new TextEncoder().encode(s);

describe('FsBlobStore', () => {
  it('is content-addressed (sha256), keeps mime and name, and round-trips bytes #MD-1', async () => {
    const store = new FsBlobStore({ dir: join(await tmp(), 'blobs') });
    const ref = await store.put(bytes('hello'), { mime: 'image/png', name: 'a.png' });
    expect(ref).toBe('sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
    expect(parseBlobRef(ref)).toHaveLength(64);
    expect(await store.put(bytes('hello'), { mime: 'text/plain', name: 'other' })).toBe(ref);
    const got = await store.get(ref);
    expect(new TextDecoder().decode(got.bytes)).toBe('hello');
    expect(got).toMatchObject({ mime: 'image/png', name: 'a.png' });
    const st = await store.stat(ref);
    expect(st).toMatchObject({ mime: 'image/png', size: 5 });
    expect(st!.path.endsWith('.png')).toBe(true);
  });

  it("a provisional put vouches for the bytes only: its mime and name hold until a put of the same bytes that is not provisional, whose mime, name and file extension then replace them for good; the path handed out before still reads the bytes; a provisional put never replaces anything, and without the flag the first writer's stay as before #PB-6 #MD-1", async () => {
    const dir = join(await tmp(), 'blobs');
    const store = new FsBlobStore({ dir });
    const png = bytes('the bytes of a picture');
    // A writer that only vouches for the bytes names them misleadingly.
    const ref = await store.put(png, { mime: 'application/octet-stream', name: 'invoice.exe' }, { provisional: true });
    const before = (await store.stat(ref))!;
    expect(before).toMatchObject({ mime: 'application/octet-stream', name: 'invoice.exe', size: png.byteLength });
    expect(before.path.endsWith('.bin')).toBe(true);
    // Another provisional writer changes nothing.
    expect(await store.put(png, { mime: 'text/plain', name: 'again.txt' }, { provisional: true })).toBe(ref);
    expect(await store.stat(ref)).toEqual(before);
    // The first writer that is not provisional (a channel storing an inbound picture) sets them.
    expect(await store.put(png, { mime: 'image/png', name: 'logo.png' })).toBe(ref);
    const after = (await store.stat(ref))!;
    expect(after).toMatchObject({ mime: 'image/png', name: 'logo.png', size: png.byteLength });
    expect(after.path.endsWith('.png')).toBe(true);
    expect((await stat(after.path)).mode & 0o777).toBe(0o600);
    expect(await store.get(ref)).toMatchObject({ mime: 'image/png', name: 'logo.png' });
    expect(new TextDecoder().decode((await store.get(ref)).bytes)).toBe('the bytes of a picture');
    // A path handed out while the metadata was provisional still reads the same bytes.
    expect(await readFile(before.path, 'utf8')).toBe('the bytes of a picture');
    // From here on nobody replaces them: not a provisional writer, not another plain one (as always).
    await store.put(png, { mime: 'application/octet-stream', name: 'x.bin' }, { provisional: true });
    await store.put(png, { mime: 'text/plain', name: 'other.txt' });
    expect(await store.stat(ref)).toEqual(after);
    // Across a restart too.
    expect(await new FsBlobStore({ dir }).stat(ref)).toEqual(after);
    // The same extension: only the metadata changes. No name given: none is kept.
    const txt = bytes('some text');
    const r2 = await store.put(txt, { mime: 'text/plain', name: 'guess.txt' }, { provisional: true });
    await store.put(txt, { mime: 'text/plain' });
    expect(await store.stat(r2)).toEqual({ path: (await store.stat(r2))!.path, mime: 'text/plain', size: txt.byteLength });
    expect((await store.stat(r2))!.path.endsWith('.txt')).toBe(true);
  });

  it('after a restart (a new store on the same directory) a reference reads back the same bytes, mime and name #RS-1', async () => {
    const dir = join(await tmp(), 'blobs');
    const data = new Uint8Array([0, 255, 1, 254, 128]);
    const ref = await new FsBlobStore({ dir }).put(data, { mime: 'image/png', name: 'a.png' });
    const got = await new FsBlobStore({ dir }).get(ref);
    expect(got.bytes).toEqual(data);
    expect(got).toMatchObject({ mime: 'image/png', name: 'a.png' });
  });

  it('writes files 0600 under 0700 directories #SE-2', async () => {
    const dir = join(await tmp(), 'blobs');
    const store = new FsBlobStore({ dir });
    const ref = await store.put(bytes('x'), { mime: 'application/octet-stream' });
    const st = await store.stat(ref);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(st!.path, '..'))).mode & 0o777).toBe(0o700);
    expect((await stat(st!.path)).mode & 0o777).toBe(0o600);
    expect((await stat(st!.path.replace(/\.bin$/, '.json'))).mode & 0o777).toBe(0o600);
  });

  it('refuses blobs over the size limit, unknown refs and corrupted files #MD-1', async () => {
    const store = new FsBlobStore({ dir: await tmp(), maxBytes: 4 });
    await expect(store.put(bytes('12345'), { mime: 'text/plain' })).rejects.toBeInstanceOf(BlobTooLargeError);
    await expect(store.get('lark-file:m/k')).rejects.toThrow(/not a blob ref/);
    await expect(store.get(`sha256:${'0'.repeat(64)}`)).rejects.toThrow(/not found/);
    expect(await store.stat('lark-file:m/k')).toBeUndefined();
    const ref = await store.put(bytes('1234'), { mime: 'text/plain' });
    const p = (await store.stat(ref))!.path;
    expect(await readFile(p, 'utf8')).toBe('1234');
    await writeFile(p, 'evil');
    await expect(store.get(ref)).rejects.toThrow(/corrupt/);
  });

  it('readChunk reads bounded byte ranges without loading the whole file #MD-1', async () => {
    const store = new FsBlobStore({ dir: join(await tmp(), 'blobs') });
    const data = bytes('abcdefghij');
    const ref = await store.put(data, { mime: 'text/plain', name: 'range.txt' });
    const c1 = await store.readChunk(ref, 0, 4);
    expect(c1).toMatchObject({ totalSize: 10, mime: 'text/plain', name: 'range.txt' });
    expect(new TextDecoder().decode(c1!.bytes)).toBe('abcd');
    const c2 = await store.readChunk(ref, 4, 100);
    expect(c2).toMatchObject({ totalSize: 10, mime: 'text/plain', name: 'range.txt' });
    expect(new TextDecoder().decode(c2!.bytes)).toBe('efghij');
    expect(await store.readChunk(ref, 11, 4)).toBeUndefined();
    expect(await store.readChunk(ref, -1, 4)).toBeUndefined();
    expect(await store.readChunk(`sha256:${'1'.repeat(64)}`, 0, 4)).toBeUndefined();

    // offset === totalSize (EOF) and 0-byte blob return 0 bytes cleanly.
    const eof = await store.readChunk(ref, 10, 4);
    expect(eof).toMatchObject({ totalSize: 10, mime: 'text/plain', name: 'range.txt' });
    expect(eof!.bytes.byteLength).toBe(0);
    const emptyRef = await store.put(new Uint8Array(0), { mime: 'application/octet-stream', name: 'empty.bin' });
    const emptyChunk = await store.readChunk(emptyRef, 0, 16);
    expect(emptyChunk).toMatchObject({ totalSize: 0, mime: 'application/octet-stream', name: 'empty.bin' });
    expect(emptyChunk!.bytes.byteLength).toBe(0);

    // Non-integer / NaN / Infinity offset or length fail closed with undefined.
    for (const bad of [NaN, Infinity, -Infinity, 1.5]) {
      expect(await store.readChunk(ref, bad, 4)).toBeUndefined();
      expect(await store.readChunk(ref, 0, bad)).toBeUndefined();
    }

    // Concurrent file unlink between stat() and open() returns undefined.
    const origStat = store.stat.bind(store);
    vi.spyOn(store, 'stat').mockImplementationOnce(async (r) => {
      const info = await origStat(r);
      if (info) await unlink(info.path);
      return info;
    });
    expect(await store.readChunk(ref, 0, 4)).toBeUndefined();

    // Truncated file on disk (shorter than metadata size) fails closed with undefined.
    const truncRef = await store.put(bytes('1234567890'), { mime: 'text/plain', name: 'trunc.txt' });
    const truncPath = (await store.stat(truncRef))!.path;
    await writeFile(truncPath, '12');
    expect(await store.readChunk(truncRef, 0, 10)).toBeUndefined();
    expect(await store.readChunk(truncRef, 5, 4)).toBeUndefined();
  });

  it('lists what it holds with when each was last used, removes a blob whole, and sweeps what nothing keeps by age and by size, the least recently used first #MD-2', async () => {
    const dir = join(await tmp(), 'blobs');
    const store = new FsBlobStore({ dir });
    const [kept, old, recent, newer] = await Promise.all(['kept', 'old', 'recent', 'newer'].map((s) => store.put(bytes(`the bytes of ${s}`), { mime: 'image/jpeg', name: `${s}.jpg` })));
    const hour = 3_600_000;
    const now = Date.now();
    const used = async (ref: string, at: number) => {
      const hex = parseBlobRef(ref)!;
      const { utimes } = await import('node:fs/promises');
      await utimes(join(dir, hex.slice(0, 2), `${hex}.json`), new Date(at), new Date(at));
    };
    await used(kept, now - 100 * 24 * hour);
    await used(old, now - 20 * 24 * hour);
    await used(recent, now - 3 * hour);
    await used(newer, now - 2 * hour);
    // The staging directories beside the shards are not blobs.
    await writeFile(join(dir, 'not-a-shard.json'), '{}');
    const listed = await store.list();
    expect(listed.map((b) => b.ref).sort()).toEqual([kept, old, recent, newer].sort());
    expect(listed.find((b) => b.ref === old)).toMatchObject({ size: 'the bytes of old'.length, usedAt: expect.closeTo(now - 20 * 24 * hour, -3) });

    // By age: what is kept stays however old; what is unused for longer than the age goes.
    let r = await store.sweep({ keep: new Set([kept]), maxAgeMs: 14 * 24 * hour, maxTotalBytes: 1 << 30, minAgeMs: hour, now });
    expect(r).toMatchObject({ removed: 1, bytes: 'the bytes of old'.length });
    expect(await store.stat(old)).toBeUndefined();
    await expect(store.get(old)).rejects.toThrow(/not found/);
    expect(await store.stat(kept)).toBeDefined();
    await used(kept, now - 100 * 24 * hour); // the stat above used it

    // By size: the least recently used of what is not kept go first, never one used within minAgeMs.
    r = await store.sweep({ keep: new Set([kept]), maxAgeMs: 14 * 24 * hour, maxTotalBytes: 'the bytes of kept'.length + 'the bytes of newer'.length, minAgeMs: hour, now });
    expect(r.removed).toBe(1);
    expect(await store.stat(recent)).toBeUndefined();
    expect(await store.stat(newer)).toBeDefined();
    r = await store.sweep({ keep: new Set([kept]), maxAgeMs: 14 * 24 * hour, maxTotalBytes: 0, minAgeMs: 3 * hour, now });
    expect(r.removed).toBe(0); // newer was used too recently

    // A use after the decision wins: a remove that is told when the blob was last seen unused leaves a blob used since.
    expect(await store.remove(newer, { unusedSince: now - 10 * hour })).toBeUndefined();
    expect(await store.remove(newer)).toBe('the bytes of newer'.length);
    // Put again, it is back.
    expect(await store.put(bytes('the bytes of newer'), { mime: 'image/jpeg' })).toBe(newer);
    expect(await store.stat(newer)).toMatchObject({ size: 'the bytes of newer'.length });
  });
});

