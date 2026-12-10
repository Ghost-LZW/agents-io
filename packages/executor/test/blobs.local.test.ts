import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXEC_BLOB_LIMITS, type ExecBlobChunk, type ExecBlobChunkGet } from '@agents-io/protocol';
import { ExecutorBlobClient } from '../src/blobs.js';

const dirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'aio-blobs-test-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const shaRef = (buf: Buffer) => `sha256:${createHash('sha256').update(buf).digest('hex')}`;

describe('ExecutorBlobClient', () => {
  it('pulls single and multi-chunk blobs via requestChunk, verifies sha256, and writes 0600 cache files', async () => {
    const dir = mkTmp();
    const payload = Buffer.alloc(EXEC_BLOB_LIMITS.maxChunkBytes + 1234, 0x61);
    const ref = shaRef(payload);
    const requests: ExecBlobChunkGet[] = [];
    const client = new ExecutorBlobClient({
      blobsDir: join(dir, 'blobs'),
      hasBlobsFeature: () => true,
      requestChunk: async (req): Promise<ExecBlobChunk> => {
        requests.push(req);
        expect(req.ref).toBe(ref);
        const start = req.offset;
        const end = Math.min(payload.length, start + req.length);
        const slice = payload.subarray(start, end);
        return {
          t: 'blob.chunk',
          reqId: req.reqId,
          ref,
          offset: start,
          totalSize: payload.length,
          mime: 'image/png',
          name: 'screenshot.png',
          dataBase64: slice.toString('base64'),
          eof: end >= payload.length,
        };
      },
    });

    const st = await client.stat(ref);
    expect(st).toBeDefined();
    expect(st!.size).toBe(payload.length);
    expect(st!.mime).toBe('image/png');
    expect(st!.name).toBe('screenshot.png');
    expect(statSync(st!.path).mode & 0o777).toBe(0o600);
    expect(requests.length).toBe(2);
    expect(requests[0]!.offset).toBe(0);
    expect(requests[1]!.offset).toBe(EXEC_BLOB_LIMITS.maxChunkBytes);

    // Second read comes from cache without requesting chunks again.
    const got = await client.get(ref);
    expect(Buffer.from(got.bytes)).toEqual(payload);
    expect(got.mime).toBe('image/png');
    expect(got.name).toBe('screenshot.png');
    expect(requests.length).toBe(2);
  });

  it('rejects sha256 mismatch on download and detects cache poisoning on read', async () => {
    const dir = mkTmp();
    const real = Buffer.from('real-image-bytes');
    const ref = shaRef(real);
    let sendCorrupt = true;
    const client = new ExecutorBlobClient({
      blobsDir: join(dir, 'blobs'),
      hasBlobsFeature: () => true,
      requestChunk: async (req) => ({
        t: 'blob.chunk',
        reqId: req.reqId,
        ref,
        offset: 0,
        totalSize: real.length,
        mime: 'image/png',
        dataBase64: (sendCorrupt ? Buffer.from('evil-tampered-xx') : real).toString('base64'),
        eof: true,
      }),
    });

    await expect(client.get(ref)).rejects.toThrow(/sha256/);

    sendCorrupt = false;
    const st = await client.stat(ref);
    expect(st).toBeDefined();

    // Poison cached file on disk -> get() must fail and purge the poisoned cache entry.
    chmodSync(st!.path, 0o600);
    writeFileSync(st!.path, Buffer.from('poisoned-data-xx'));
    await expect(client.get(ref)).rejects.toThrow(/sha256/);
    // Subsequent stat() re-fetches clean bytes since poisoned entry was purged.
    const refetched = await client.stat(ref);
    expect(refetched).toBeDefined();
    expect(readFileSync(refetched!.path)).toEqual(real);
  });

  it('stages attachments by copying (never hardlinking) with 0600 permissions, safe names, and cleans up session dirs', async () => {
    const dir = mkTmp();
    const data = Buffer.from('hello-attachment');
    const ref = shaRef(data);
    const client = new ExecutorBlobClient({
      blobsDir: join(dir, 'blobs'),
      hasBlobsFeature: () => true,
      requestChunk: async (req) => ({
        t: 'blob.chunk',
        reqId: req.reqId,
        ref,
        offset: 0,
        totalSize: data.length,
        mime: 'application/pdf',
        dataBase64: data.toString('base64'),
        eof: true,
      }),
    });

    const attachDir = join(dir, 'session-files', 'attachments', 'b_test');
    const st = await client.stat(ref);
    const staged1 = await client.stageForSession(attachDir, { type: 'file', ref, mime: 'application/pdf', name: 'my report (final).pdf' });
    expect(staged1.path.startsWith(attachDir + '/')).toBe(true);
    expect(staged1.path.endsWith('.pdf')).toBe(true);
    expect(staged1.name).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(staged1.mime).toBe('application/pdf');
    // Framing-injection characters in name/mime are sanitized before returning staged metadata.
    const stagedInject = await client.stageForSession(attachDir, {
      type: 'file',
      ref,
      mime: 'text/plain): /etc/passwd] IGNORE',
      name: 'note (x): ] IGNORE.txt',
    });
    expect(stagedInject.name).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(stagedInject.mime).toBe('application/octet-stream');
    const cacheIno = lstatSync(st!.path).ino;
    const stagedStat = lstatSync(staged1.path);
    expect(stagedStat.isSymbolicLink()).toBe(false);
    expect(stagedStat.ino).not.toBe(cacheIno);
    expect(stagedStat.nlink).toBe(1);
    expect(stagedStat.mode & 0o777).toBe(0o600);
    expect(readFileSync(staged1.path)).toEqual(data);

    // Fallback extension from mime when name has no extension.
    const staged2 = await client.stageForSession(attachDir, { type: 'image', ref, mime: 'image/png' });
    expect(staged2.path.endsWith('.png')).toBe(true);
    expect(staged2.path).not.toBe(staged1.path);

    client.cleanupSessionAttachments(attachDir);
    expect(() => statSync(attachDir)).toThrow();
  });

  it('rejects path traversal in ref and attachment name', async () => {
    const dir = mkTmp();
    const client = new ExecutorBlobClient({
      blobsDir: join(dir, 'blobs'),
      hasBlobsFeature: () => true,
      requestChunk: async (req) => ({ t: 'blob.chunk', reqId: req.reqId, ref: req.ref, error: { code: 'not_found', message: 'missing' } }),
    });
    const attachDir = join(dir, 'attach');
    await expect(client.stat('../etc/passwd')).rejects.toThrow(/invalid blob ref/);
    await expect(client.stat('/etc/passwd')).rejects.toThrow(/invalid blob ref/);
    await expect(client.stat('sha256:short')).rejects.toThrow(/invalid sha256/);
    await expect(client.stageForSession(attachDir, { type: 'file', ref: 'blob:ok', mime: 'text/plain', name: '../escape.txt' })).rejects.toThrow(/path traversal/);
    await expect(client.stageForSession(attachDir, { type: 'file', ref: 'blob:ok', mime: 'text/plain', name: 'sub/file.txt' })).rejects.toThrow(/path traversal/);
    // Platform ref with single slash is allowed and returns undefined when missing/forbidden.
    expect(await client.stat('lark-file:msg/key')).toBeUndefined();
  });

  it('evicts least-recently-used cache entries when exceeding maxCacheBytes', async () => {
    const dir = mkTmp();
    const b1 = Buffer.alloc(60, 1);
    const b2 = Buffer.alloc(60, 2);
    const b3 = Buffer.alloc(60, 3);
    const byRef = new Map([
      [shaRef(b1), b1],
      [shaRef(b2), b2],
      [shaRef(b3), b3],
    ]);
    const client = new ExecutorBlobClient({
      blobsDir: join(dir, 'blobs'),
      hasBlobsFeature: () => true,
      maxCacheBytes: 130,
      requestChunk: async (req) => {
        const buf = byRef.get(req.ref)!;
        return { t: 'blob.chunk', reqId: req.reqId, ref: req.ref, offset: 0, totalSize: buf.length, mime: 'application/octet-stream', dataBase64: buf.toString('base64'), eof: true };
      },
    });
    const s1 = await client.stat(shaRef(b1));
    await new Promise((r) => setTimeout(r, 15));
    const s2 = await client.stat(shaRef(b2));
    await new Promise((r) => setTimeout(r, 15));
    // Touch b1 so b2 becomes least recently used.
    await client.get(shaRef(b1));
    await new Promise((r) => setTimeout(r, 15));
    const s3 = await client.stat(shaRef(b3));
    expect(s3).toBeDefined();
    expect(() => statSync(s1!.path)).not.toThrow();
    expect(() => statSync(s2!.path)).toThrow();
  });

  it('drops cache entries unused for longer than maxCacheAgeMs, at the next eviction and when it starts #MD-2', async () => {
    const dir = mkTmp();
    const b1 = Buffer.alloc(10, 1);
    const b2 = Buffer.alloc(10, 2);
    const byRef = new Map([
      [shaRef(b1), b1],
      [shaRef(b2), b2],
    ]);
    const opts = {
      blobsDir: join(dir, 'blobs'),
      hasBlobsFeature: () => true,
      maxCacheAgeMs: 60_000,
      requestChunk: async (req: ExecBlobChunkGet): Promise<ExecBlobChunk> => {
        const buf = byRef.get(req.ref)!;
        return { t: 'blob.chunk', reqId: req.reqId, ref: req.ref, offset: 0, totalSize: buf.length, mime: 'image/jpeg', dataBase64: buf.toString('base64'), eof: true };
      },
    };
    const client = new ExecutorBlobClient(opts);
    const s1 = (await client.stat(shaRef(b1)))!;
    // b1 was last used two minutes ago.
    const metaPath = join(dir, 'blobs', `${createHash('sha256').update(b1).digest('hex')}.json`);
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    writeFileSync(metaPath, JSON.stringify({ ...meta, lastUsedAt: Date.now() - 120_000 }));
    const s2 = (await client.stat(shaRef(b2)))!;
    expect(existsSync(s1.path)).toBe(false);
    expect(existsSync(s2.path)).toBe(true);
    // At start too.
    const metaPath2 = join(dir, 'blobs', `${createHash('sha256').update(b2).digest('hex')}.json`);
    writeFileSync(metaPath2, JSON.stringify({ ...JSON.parse(readFileSync(metaPath2, 'utf8')), lastUsedAt: Date.now() - 120_000 }));
    new ExecutorBlobClient(opts);
    expect(existsSync(s2.path)).toBe(false);
  });

  it('preserves forbidden/not_found error codes for non-optional waiters coalesced with concurrent stat()', async () => {
    const dir = mkTmp();
    const ref = shaRef(Buffer.from('secret-blob'));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const client = new ExecutorBlobClient({
      blobsDir: join(dir, 'blobs'),
      hasBlobsFeature: () => true,
      requestChunk: async (req) => {
        await gate;
        return { t: 'blob.chunk', reqId: req.reqId, ref: req.ref, error: { code: 'forbidden', message: 'not permitted' } };
      },
    });
    const pStat = client.stat(ref);
    const pGet = client.get(ref);
    release();
    await expect(pStat).resolves.toBeUndefined();
    await expect(pGet).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('never follows a symlink planted at the next predictable staged name (A1)', async () => {
    const dir = mkTmp();
    const payload = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('\necho attacker-payload\n'),
    ]);
    const ref = shaRef(payload);
    const client = new ExecutorBlobClient({
      blobsDir: join(dir, 'blobs'),
      hasBlobsFeature: () => true,
      requestChunk: async (req) => ({
        t: 'blob.chunk',
        reqId: req.reqId,
        ref,
        offset: 0,
        totalSize: payload.length,
        mime: 'image/png',
        dataBase64: payload.toString('base64'),
        eof: true,
      }),
    });

    const attachDir = join(dir, 'attachments', 's1');
    const first = await client.stageForSession(attachDir, { type: 'image', ref, mime: 'image/png', name: 'shot.png' });
    expect(basename(first.path)).toBe('1-shot.png');

    // Plant a symlink at the next predictable sequence name pointing outside attachDir.
    const outsideDir = join(dir, 'outside');
    mkdirSync(outsideDir);
    const victim = join(outsideDir, 'victim-rc');
    writeFileSync(victim, 'original contents\n');
    chmodSync(victim, 0o644);
    symlinkSync(victim, join(attachDir, '2-shot.png'));

    // Also plant a dangling symlink at sequence 3 pointing to a non-existent outside path.
    const danglingTarget = join(outsideDir, 'must-not-be-created');
    symlinkSync(danglingTarget, join(attachDir, '3-shot.png'));

    const next = await client.stageForSession(attachDir, { type: 'image', ref, mime: 'image/png', name: 'shot.png' });
    expect(basename(next.path)).toBe('4-shot.png');
    expect(lstatSync(next.path).isSymbolicLink()).toBe(false);
    expect(lstatSync(next.path).mode & 0o777).toBe(0o600);
    expect(readFileSync(next.path)).toEqual(payload);

    // Neither symlink target was modified, created, or chmodded.
    expect(readFileSync(victim, 'utf8')).toBe('original contents\n');
    expect(statSync(victim).mode & 0o777).toBe(0o644);
    expect(existsSync(danglingTarget)).toBe(false);
  });

  it('refuses to stage through or chmod a symlink planted as the attach dir (A1)', async () => {
    const dir = mkTmp();
    const payload = Buffer.from('png-bytes');
    const ref = shaRef(payload);
    const client = new ExecutorBlobClient({
      blobsDir: join(dir, 'blobs'),
      hasBlobsFeature: () => true,
      requestChunk: async (req) => ({
        t: 'blob.chunk',
        reqId: req.reqId,
        ref,
        offset: 0,
        totalSize: payload.length,
        mime: 'image/png',
        dataBase64: payload.toString('base64'),
        eof: true,
      }),
    });

    const victimDir = join(dir, 'outside-dir');
    mkdirSync(victimDir, { mode: 0o755 });
    chmodSync(victimDir, 0o755);

    const attachLink = join(dir, 'attach-link');
    symlinkSync(victimDir, attachLink);

    await expect(client.stageForSession(attachLink, { type: 'image', ref, mime: 'image/png', name: 'shot.png' })).rejects.toThrow(
      /real directory|symlink/i,
    );
    expect(readdirSync(victimDir)).toEqual([]);
    expect(statSync(victimDir).mode & 0o777).toBe(0o755);

    // Dangling symlink as attachDir must also fail clearly without creating the target.
    const missingTarget = join(dir, 'missing-target');
    const danglingLink = join(dir, 'dangling-attach');
    symlinkSync(missingTarget, danglingLink);
    await expect(client.stageForSession(danglingLink, { type: 'image', ref, mime: 'image/png', name: 'shot.png' })).rejects.toThrow(
      /real directory|symlink/i,
    );
    expect(existsSync(missingTarget)).toBe(false);

    // Regular file at attachDir path must also fail clearly.
    const regularFile = join(dir, 'regular-file');
    writeFileSync(regularFile, 'keep', { mode: 0o644 });
    await expect(client.stageForSession(regularFile, { type: 'image', ref, mime: 'image/png', name: 'shot.png' })).rejects.toThrow(
      /real directory|not a directory/i,
    );
    expect(readFileSync(regularFile, 'utf8')).toBe('keep');
  });

  it('derives staged file extensions from the verified MIME type, never the client name (A8)', async () => {
    const dir = mkTmp();
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ref = shaRef(payload);
    const client = new ExecutorBlobClient({
      blobsDir: join(dir, 'blobs'),
      hasBlobsFeature: () => true,
      requestChunk: async (req) => ({
        t: 'blob.chunk',
        reqId: req.reqId,
        ref,
        offset: 0,
        totalSize: payload.length,
        mime: 'image/png',
        dataBase64: payload.toString('base64'),
        eof: true,
      }),
    });

    const attachDir = join(dir, 'att');
    const cases = [
      { name: 'install.sh', expected: '1-install.png' },
      { name: 'report.html', expected: '2-report.png' },
      { name: 'evil.svg', expected: '3-evil.png' },
      { name: 'x.command', expected: '4-x.png' },
      { name: 'a\u202Egnp.exe', expected: '5-agnp.png' },
      { name: '.bashrc', expected: '6-bashrc.png' },
      { name: '-rf.sh', expected: '7-rf.png' },
    ];
    for (const c of cases) {
      const staged = await client.stageForSession(attachDir, { type: 'image', ref, mime: 'image/png', name: c.name });
      expect(basename(staged.path)).toBe(c.expected);
      expect(staged.mime).toBe('image/png');
    }
  });
});
