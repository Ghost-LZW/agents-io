import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { KernelContext, ModuleManifest } from '@agents-io/protocol';
import { MemorySessionLog } from '@agents-io/session';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { ModuleRegistry } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { Gateway, resolveConfig } from '../src/defaults.js';
import { cleanups, until } from './helpers.js';

/*
 * SE-8: a module reads the blobs one session's log names, by the SE-7 rule, and nothing else: a ref
 * the session never saw answers as one the store does not hold.
 */

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'aio-sblob-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let kernel: KernelContext | undefined;
  const probe: ModuleManifest = { id: 'probe', kind: 'feature', setup: (k) => ((kernel = k), {}) };
  const moduleRegistry = new ModuleRegistry([...builtinModules.modules, probe]);
  const base = resolveConfig({ dataDir: dir, policy: { owners: ['fake:alice'] }, local: { principal: 'me' } }, { env: {}, baseDir: dir, cwd: dir, moduleRegistry });
  const config = { ...base, socketPath: join(dir, 'run', 'aio.sock'), blobs: { ...base.blobs, dir: join(dir, 'blobs') } };
  const chat = new FakeChannel('fake');
  const harness = new FakeHarness(async (t) => t.emit({ t: 'text.snapshot', text: 'seen', final: true }, { audience: 'answer' }));
  const gw = await Gateway.start({ config, harness, log: new MemorySessionLog(), channels: [{ adapter: chat }], logger: () => {}, moduleRegistry });
  cleanups.push(() => gw.stop());
  return { gw, chat, kernel: () => kernel! };
}

describe('a module reads the blobs a session saw (SE-8)', () => {
  it('stat and ranged reads of a ref an input of the session carried; another session\'s ref, or one never seen, is undefined #SE-8 #SE-7', async () => {
    const w = await setup();
    const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
    const photo = new TextEncoder().encode('a photo, pasted');
    const ref = await w.gw.blobs.put(photo, { mime: 'image/png', name: 'store-name.png' });
    const other = await w.gw.blobs.put(new TextEncoder().encode('another conversation\'s file'), { mime: 'text/plain' });
    await w.chat.inject({ sender: alice, content: [{ type: 'text', text: 'look' }, { type: 'image', ref, mime: 'image/png', name: 'shot.png' }] });
    await w.chat.inject({ sender: alice, conversation: { id: 'c2', kind: 'dm' }, content: [{ type: 'file', ref: other, mime: 'text/plain' }] });
    const key = 'fake:default:c1';
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
    const blobs = w.kernel().sessionBlobs!;
    expect(blobs).toBeDefined();
    // The name the session saw, not the store's.
    expect(await blobs.stat(key, ref)).toEqual({ size: photo.byteLength, mime: 'image/png', name: 'shot.png' });
    const head = await blobs.readChunk(key, ref, 0, 4);
    expect(Buffer.from(head!.bytes).toString()).toBe('a ph');
    expect(head).toMatchObject({ totalSize: photo.byteLength, mime: 'image/png', name: 'shot.png' });
    const rest = await blobs.readChunk(key, ref, 4, 1024);
    expect(Buffer.from(rest!.bytes).toString()).toBe('oto, pasted');
    // In the store, but this session never saw it: as absent.
    expect(await blobs.stat(key, other)).toBeUndefined();
    expect(await blobs.readChunk(key, other, 0, 16)).toBeUndefined();
    expect(await blobs.stat(key, `sha256:${'f'.repeat(64)}`)).toBeUndefined();
    expect(() => blobs.readChunk(key, ref, 0, 10 * 1024 * 1024)).toThrow(/length/);
  });
});
