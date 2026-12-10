import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLIENT_FRAME_TYPES,
  CLIENT_KEY_SCOPES,
  HOST_REQUEST_FRAME_TYPES,
  type ClientKeyScope,
} from '@agents-io/protocol';
import { FsBlobStore } from '@agents-io/session';
import {
  CLIENT_KEY_PREFIX,
  ClientBlobs,
  ClientKeyError,
  ClientKeyLimiter,
  ClientKeys,
  DEFAULT_CLIENT_KEY_LIMITS,
  classifyClientKeyFrame,
  clientKeyIdOfOrigin,
  clientKeyOrigin,
  isValidClientKeyId,
  localPathUnderRoots,
  normalizeRemotePath,
  remotePathUnderRoots,
} from '../src/index.js';
import { DaemonRecords } from '../src/records.js';
import type { Peer } from '../src/local-server.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aio-ck-unit-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function fakePeer(id: string): { peer: Peer; ended: () => string | undefined } {
  const ac = new AbortController();
  let reason: string | undefined;
  const peer: Peer = {
    id,
    signal: ac.signal,
    send: () => true,
    request: async () => ({ v: 1, type: 'result', id: 'r', ok: false, error: { code: 'disconnected', message: 'closed' } }),
    end: (r) => {
      reason = r;
      ac.abort();
    },
  };
  return { peer, ended: () => reason };
}

describe('ClientKeys store and constant-time verification', () => {
  it('issues aioc_<id>_<secret>, stores only SHA-256 hash, lists without secret, rotates and revokes #CK-1 #CK-4', () => {
    let now = 1_700_000_000_000;
    const records = new DaemonRecords();
    cleanups.push(() => records.close());
    const keys = new ClientKeys(records, () => now);

    const issued = keys.issue('runner-1', {
      scopes: ['machines:read', 'sessions:create', 'machines:read'],
      bounds: { agents: ['dev'], machines: ['box-a'], cwdRoots: ['/work'], harnesses: ['cc'], permissionModes: ['restricted'] },
      label: 'ci automation',
    });
    expect(issued.key).toMatch(/^aioc_runner-1_[A-Za-z0-9_-]{43}$/);
    expect(issued.key.startsWith(CLIENT_KEY_PREFIX)).toBe(true);
    expect(issued.keyId).toBe(sha(issued.key).slice(0, 12));
    expect(issued.scopes).toEqual(['machines:read', 'sessions:create']);
    expect(issued.createdAt).toBe(now);

    // Duplicate issue refused with key_exists.
    expect(() => keys.issue('runner-1', { scopes: [] })).toThrowError(ClientKeyError);
    try {
      keys.issue('runner-1', { scopes: [] });
    } catch (e) {
      expect((e as ClientKeyError).code).toBe('key_exists');
    }

    // Stored row holds only SHA-256 digest, never plaintext key.
    const stored = records.clientKeys();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.hash).toBe(sha(issued.key));
    expect(JSON.stringify(stored)).not.toContain(issued.key);

    // Listing exposes keyId and metadata, never hash or secret.
    const listed = keys.list();
    expect(listed).toEqual([
      {
        id: 'runner-1',
        keyId: issued.keyId,
        scopes: ['machines:read', 'sessions:create'],
        bounds: { agents: ['dev'], machines: ['box-a'], cwdRoots: ['/work'], harnesses: ['cc'], permissionModes: ['restricted'] },
        label: 'ci automation',
        createdAt: now,
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain(issued.key);
    expect(JSON.stringify(listed)).not.toContain(stored[0]!.hash);

    // Verify succeeds and returns VerifiedClientKey without secret/hash.
    const verified = keys.verify(issued.key);
    expect(verified).toMatchObject({ id: 'runner-1', keyId: issued.keyId, scopeList: ['machines:read', 'sessions:create'] });
    expect(verified?.scopes.has('machines:read')).toBe(true);
    expect(verified?.scopes.has('blobs:put')).toBe(false);
    expect(keys.current('runner-1', issued.keyId)).toBeDefined();

    // Rotate replaces secret, preserves scopes/bounds/label, invalidates old secret immediately.
    now += 5000;
    const rotated = keys.rotate('runner-1');
    expect(rotated.key).toMatch(/^aioc_runner-1_[A-Za-z0-9_-]{43}$/);
    expect(rotated.key).not.toBe(issued.key);
    expect(rotated.rotatedAt).toBe(now);
    expect(rotated.scopes).toEqual(['machines:read', 'sessions:create']);
    expect(rotated.bounds).toEqual(issued.bounds);
    expect(rotated.label).toBe('ci automation');
    expect(keys.verify(issued.key)).toBeUndefined();
    expect(keys.current('runner-1', issued.keyId)).toBeUndefined();
    expect(keys.verify(rotated.key)?.keyId).toBe(rotated.keyId);
    expect(keys.current('runner-1', rotated.keyId)).toBeDefined();

    // Revoke deletes key and stops verifying immediately; second revoke is idempotent false.
    expect(keys.revoke('runner-1')).toBe(true);
    expect(keys.verify(rotated.key)).toBeUndefined();
    expect(keys.current('runner-1', rotated.keyId)).toBeUndefined();
    expect(keys.list()).toEqual([]);
    expect(keys.revoke('runner-1')).toBe(false);
    expect(() => keys.rotate('runner-1')).toThrowError(ClientKeyError);
  });

  it('rejects invalid client key ids and unknown scopes #CK-1 #CK-2', () => {
    const records = new DaemonRecords();
    cleanups.push(() => records.close());
    const keys = new ClientKeys(records);

    for (const bad of ['', 'Upper', 'has_underscore', '../escape', 'a..b', 'trailing.', '-dash', 'a/b', 'x'.repeat(65)]) {
      expect(isValidClientKeyId(bad), bad).toBe(false);
      expect(() => keys.issue(bad, { scopes: [] })).toThrowError(ClientKeyError);
    }
    expect(() => keys.issue('ok-id', { scopes: ['not:a:scope'] })).toThrowError(ClientKeyError);
  });

  it('verify scans every stored digest without early exit for match, wrong secret, revoked, or unknown #CK-4', () => {
    const rows = [
      { id: 'alpha', hash: sha('aioc_alpha_secret1'), scopes: ['machines:read'] as ClientKeyScope[], createdAt: 1 },
      { id: 'beta', hash: sha('aioc_beta_secret2'), scopes: ['models:read'] as ClientKeyScope[], createdAt: 2 },
      { id: 'gamma', hash: sha('aioc_gamma_secret3'), scopes: ['waits'] as ClientKeyScope[], createdAt: 3 },
    ];
    let reads = 0;
    const keys = new ClientKeys({
      clientKeys: () =>
        rows.map((r) => ({
          ...r,
          get hash() {
            reads++;
            return r.hash;
          },
        })),
      putClientKey: () => undefined,
      delClientKey: () => false,
    });

    const cases = [
      'aioc_alpha_secret1', // first row match
      'aioc_gamma_secret3', // last row match
      'aioc_alpha_wrong_secret', // existing id, wrong secret
      'aioc_unknown_secret', // unknown id
      'not-even-prefixed', // malformed format
    ];
    for (const token of cases) {
      reads = 0;
      keys.verify(token);
      // Every single row's hash is read in constant-time verification — no early return on match or prefix.
      expect(reads, token).toBe(rows.length);
    }
  });

  it('clientKeyOrigin stamps non-owner, non-host system principal and round-trips clientKeyIdOfOrigin #CK-3', () => {
    const o = clientKeyOrigin('worker-a');
    expect(o.principal).toEqual({ id: 'client:worker-a', labels: ['client'] });
    expect(o.principal?.labels).not.toContain('owner');
    expect(o.adapter).toBe('client');
    expect(clientKeyIdOfOrigin(o)).toBe('worker-a');
    expect(clientKeyIdOfOrigin({ kind: 'system', principal: { id: 'host:admin', labels: ['host'] }, evidence: 'device_only', via: 'host:admin', adapter: 'host' })).toBeUndefined();
    expect(clientKeyIdOfOrigin({ kind: 'human', principal: { id: 'me', labels: ['owner'] }, evidence: 'device_only', via: 'local', adapter: 'local' })).toBeUndefined();
  });
});

describe('classifyClientKeyFrame strict default-deny scope table', () => {
  it('maps every allowed frame to its exact scope and forbids every admin, config, rule, tenant, adopt, resolve and host frame #CK-2 #CK-4', () => {
    const allowedFrames: Array<[Record<string, unknown>, ClientKeyScope]> = [
      [{ type: 'machines' }, 'machines:read'],
      [{ type: 'models' }, 'models:read'],
      [{ type: 'session.create' }, 'sessions:create'],
      [{ type: 'sessions' }, 'sessions:read'],
      [{ type: 'sessions.past' }, 'sessions:read'],
      [{ type: 'session.info' }, 'sessions:read'],
      [{ type: 'session.history' }, 'sessions:read'],
      [{ type: 'session.read' }, 'sessions:read'],
      [{ type: 'session.config' }, 'sessions:read'],
      [{ type: 'requests.list' }, 'sessions:read'],
      [{ type: 'command', command: { type: 'subscribe' } }, 'sessions:read'],
      [{ type: 'command', command: { type: 'unsubscribe' } }, 'sessions:read'],
      [{ type: 'command', command: { type: 'input' } }, 'sessions:control'],
      [{ type: 'command', command: { type: 'interrupt' } }, 'sessions:control'],
      [{ type: 'command', command: { type: 'control' } }, 'sessions:control'],
      [{ type: 'session.config.set' }, 'sessions:control'],
      [{ type: 'session.archive' }, 'sessions:control'],
      [{ type: 'session.close' }, 'sessions:control'],
      [{ type: 'session.rename' }, 'sessions:control'],
      [{ type: 'session.files' }, 'sessions:files'],
      [{ type: 'session.item.diff' }, 'sessions:files'],
      [{ type: 'session.diff.file' }, 'sessions:files'],
      [{ type: 'session.git.status' }, 'sessions:files'],
      [{ type: 'session.git.diff' }, 'sessions:files'],
      [{ type: 'session.fs.list' }, 'sessions:files'],
      [{ type: 'session.fs.read' }, 'sessions:files'],
      [{ type: 'session.fs.find' }, 'sessions:files'],
      [{ type: 'blob.put' }, 'blobs:put'],
      [{ type: 'wait.add' }, 'waits'],
      [{ type: 'wait.remove' }, 'waits'],
      [{ type: 'wait.resume' }, 'waits'],
      [{ type: 'wait.list' }, 'waits'],
      [{ type: 'notices.read' }, 'waits'],
      [{ type: 'notices.ack' }, 'waits'],
      [{ type: 'session.tell', target: 'owner' }, 'tell:owner'],
    ];

    const seenScopes = new Set<ClientKeyScope>();
    for (const [frame, expectedScope] of allowedFrames) {
      const cls = classifyClientKeyFrame(frame);
      expect(cls, JSON.stringify(frame)).toMatchObject({ kind: 'scoped', scope: expectedScope });
      seenScopes.add(expectedScope);
    }
    // Every declared scope is reachable by at least one frame.
    expect([...seenScopes].sort()).toEqual([...CLIENT_KEY_SCOPES].sort());

    // Every host frame except blob.put is unconditionally forbidden.
    for (const hostType of HOST_REQUEST_FRAME_TYPES) {
      if (hostType === 'blob.put') continue;
      expect(classifyClientKeyFrame({ type: hostType }), hostType).toMatchObject({ kind: 'forbidden' });
    }

    // Forbidden client frames: resolve, adopt, rules, appointments, watches, topics, listen, ask, non-owner tell, tui.attach, session.hello, module.connect, whoami, features.
    const forbiddenClientTypes = new Set<string>([
      'session.adopt',
      'tui.attach',
      'session.hello',
      'caller.whoami',
      'client.features',
      'agents.list',
      'module.connect',
      'rules.list',
      'rules.add',
      'rules.remove',
      'rules.test',
      'appointments.list',
      'appointments.add',
      'appointments.remove',
      'requests.appointed.list',
      'requests.overturn',
      'request.appointed.reply',
      'watch.add',
      'watch.remove',
      'watch.list',
      'topic.list',
      'topic.switch',
      'session.ask',
      'listen.add',
      'listen.list',
      'listen.stop',
      'listen.next',
      'listen.consent',
      'listen.timer.add',
      'listen.timer.list',
      'listen.timer.cancel',
      'listen.timer.pause',
      'listen.timer.resume',
      'dispatched.list',
      'deliveries.list',
      'items.list',
    ]);
    for (const t of forbiddenClientTypes) {
      expect(CLIENT_FRAME_TYPES).toContain(t);
      expect(classifyClientKeyFrame({ type: t }), t).toMatchObject({ kind: 'forbidden' });
    }
    expect(classifyClientKeyFrame({ type: 'command', command: { type: 'resolve' } })).toMatchObject({ kind: 'forbidden' });
    expect(classifyClientKeyFrame({ type: 'session.tell', target: 's:other:123' })).toMatchObject({ kind: 'forbidden' });
  });
});

describe('ClientKeyLimiter and ClientBlobs bounds', () => {
  it('enforces per-key and total connection limits, drops live peers, and bounds per-key and total frames/sec #CK-1 #CK-4', () => {
    let now = 10_000;
    const lim = new ClientKeyLimiter({
      maxConnectionsPerKey: 2,
      maxTotalConnections: 3,
      maxFramesPerSecondPerKey: 3,
      maxFramesPerSecondTotal: 4,
      now: () => now,
    });

    const p1 = fakePeer('p1');
    const p2 = fakePeer('p2');
    const p3 = fakePeer('p3');

    const r1 = lim.reserveConnection('a');
    expect(r1.ok).toBe(true);
    lim.attachPeer(p1.peer, { id: 'a', keyId: 'k1' });
    if (r1.ok) r1.release();

    const r2 = lim.reserveConnection('a');
    expect(r2.ok).toBe(true);
    lim.attachPeer(p2.peer, { id: 'a', keyId: 'k1' });
    if (r2.ok) r2.release();

    // Per-key limit (2) reached for 'a'.
    expect(lim.reserveConnection('a')).toMatchObject({ ok: false, scope: 'per_key' });

    // Key 'b' can open 1 connection (total now 3).
    const r3 = lim.reserveConnection('b');
    expect(r3.ok).toBe(true);
    lim.attachPeer(p3.peer, { id: 'b', keyId: 'k2' });
    if (r3.ok) r3.release();

    // Total limit (3) reached even for a fresh key 'c'.
    expect(lim.reserveConnection('c')).toMatchObject({ ok: false, scope: 'total' });

    // Dropping 'a' closes both of its peers and frees slots.
    expect(lim.dropKey('a', 'rotated')).toBe(2);
    expect(p1.ended()).toBe('rotated');
    expect(p2.ended()).toBe('rotated');
    expect(p3.ended()).toBeUndefined();
    expect(lim.connectionsOf('a')).toBe(0);
    expect(lim.totalConnections()).toBe(1);

    // Frame rate per-key (3/s) and total (4/s).
    expect(lim.checkFrameRate('a').ok).toBe(true);
    expect(lim.checkFrameRate('a').ok).toBe(true);
    expect(lim.checkFrameRate('a').ok).toBe(true);
    expect(lim.checkFrameRate('a')).toMatchObject({ ok: false, scope: 'per_key' });
    expect(lim.checkFrameRate('b').ok).toBe(true); // total = 4
    expect(lim.checkFrameRate('b')).toMatchObject({ ok: false, scope: 'total' });

    // After 1 second window elapses, both keys can send again.
    now += 1001;
    expect(lim.checkFrameRate('a').ok).toBe(true);
    expect(lim.checkFrameRate('b').ok).toBe(true);
  });

  it('bounds ClientBlobs per key and in total, and promotes only the uploading key\'s own blobs #CK-4', async () => {
    const dir = tmpDir();
    const store = new FsBlobStore({ dir: join(dir, 'blobs'), maxBytes: 4096 });
    const blobs = new ClientBlobs({
      store,
      uploadsDir: join(dir, 'client-uploads'),
      limits: {
        ...DEFAULT_CLIENT_KEY_LIMITS,
        maxBlobBytesPerKey: 100,
        maxBlobBytesTotal: 150,
      },
      log: () => undefined,
      sweepEveryMs: 0,
    });
    cleanups.push(() => blobs.close());

    const b60 = Buffer.alloc(60, 0x61);
    const b50 = Buffer.alloc(50, 0x62);
    const b45 = Buffer.alloc(45, 0x63);
    const b55 = Buffer.alloc(55, 0x64);

    // Key 'a' uploads 60 bytes: OK.
    const r1 = await blobs.put('a', { base64: b60.toString('base64') });
    expect(r1).toMatchObject({ ok: true, value: { size: 60 } });
    const refA = (r1 as { ok: true; value: { ref: string } }).value.ref;

    // Key 'a' tries +50 bytes (110 > 100 per-key limit): quota_exceeded.
    const r2 = await blobs.put('a', { base64: b50.toString('base64') });
    expect(r2).toMatchObject({ ok: false, code: 'quota_exceeded' });

    // Key 'b' uploads 55 bytes (total 115 <= 150): OK.
    const r3 = await blobs.put('b', { base64: b55.toString('base64') });
    expect(r3).toMatchObject({ ok: true, value: { size: 55 } });
    const refB = (r3 as { ok: true; value: { ref: string } }).value.ref;

    // Key 'b' tries +45 bytes (b=100 OK per-key, but total 160 > 150): quota_exceeded.
    const r4 = await blobs.put('b', { base64: b45.toString('base64') });
    expect(r4).toMatchObject({ ok: false, code: 'quota_exceeded' });

    // Key 'a' can promote its own blob to shared store, NEVER 'b'\'s blob or an owner blob.
    const ownerRef = await store.put(Buffer.from('owner secret'), { mime: 'text/plain' });
    expect(await blobs.promoteContent('a', [{ type: 'file', ref: refA, mime: 'text/plain', name: 'a.txt' }])).toEqual({ ok: true });
    expect(await store.stat(refA)).toBeDefined();
    expect(await blobs.promoteContent('a', [{ type: 'file', ref: refB, mime: 'text/plain' }])).toMatchObject({ ok: false, code: 'unknown_blob' });
    expect(await blobs.promoteContent('a', [{ type: 'file', ref: ownerRef, mime: 'text/plain' }])).toMatchObject({ ok: false, code: 'unknown_blob' });

    // Forgetting 'a' frees total quota so 'b' can now upload 45 bytes.
    blobs.forget('a');
    expect(await blobs.put('b', { base64: b45.toString('base64') })).toMatchObject({ ok: true, value: { size: 45 } });

    // Racing forget against an in-flight put aborts the upload and leaves zero staged files for that key.
    const inflight = blobs.put('c', { base64: Buffer.alloc(10, 0x65).toString('base64') });
    blobs.forget('c');
    expect(await inflight).toMatchObject({ ok: false, code: 'unauthorized' });
  });

  it('rejects ~/ dot-dot escapes in remotePathUnderRoots, expands ~ in localPathUnderRoots, and advances generation across revoke/re-issue #CK-3 #CK-4', () => {
    // Remote path traversal checks (Finding 1).
    expect(normalizeRemotePath('~/../../etc')).toBeUndefined();
    expect(normalizeRemotePath('~//../../etc')).toBeUndefined();
    expect(normalizeRemotePath('~/../work')).toBeUndefined();
    expect(normalizeRemotePath('~/sub/../../etc')).toBeUndefined();
    expect(normalizeRemotePath('relative/path')).toBeUndefined();
    expect(normalizeRemotePath('~/sub/../work')).toBe('~/work');
    expect(remotePathUnderRoots('~/../../etc', ['~'])).toBe(false);
    expect(remotePathUnderRoots('~/../work', ['~/work'])).toBe(false);
    expect(remotePathUnderRoots('~/work/repo', ['~/work'])).toBe(true);
    expect(remotePathUnderRoots('/srv/work/../../etc', ['/srv/work'])).toBe(false);
    expect(remotePathUnderRoots('/srv/work/sub', ['/srv/work'])).toBe(true);

    // Local ~ expansion check.
    const home = tmpDir();
    expect(localPathUnderRoots(home, ['~'], home)).toBe(true);
    expect(localPathUnderRoots('~', ['~'], home)).toBe(true);

    // Key generation monotonicity across issue / rotate / revoke / re-issue (Finding 5).
    const records = new DaemonRecords();
    cleanups.push(() => records.close());
    const keys = new ClientKeys(records);
    expect(keys.generationOf('worker')).toBeUndefined();
    keys.issue('worker', { scopes: ['sessions:create'] });
    const g1 = keys.generationOf('worker');
    expect(g1).toBe(1);
    keys.rotate('worker');
    expect(keys.generationOf('worker')).toBe(g1); // rotate preserves generation
    keys.revoke('worker');
    expect(keys.generationOf('worker')).toBeUndefined();
    keys.issue('worker', { scopes: ['sessions:create'] });
    expect(keys.generationOf('worker')).toBeGreaterThan(g1!); // re-issued key gets a new generation
  });
});
