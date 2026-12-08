import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';
import { OwnerByRule, type KernelContext, type ModuleManifest, type Origin, type WaitNotice } from '@agents-io/protocol';
import { ModuleRegistry } from '@agents-io/kernel';
import { ownerFeedGroups, WaitRegistry } from '@agents-io/session';
import { builtinModules } from '../src/bundle.js';
import { cli } from './cli-helpers.js';
import { daemon, until } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tmpDir(prefix = 'aio-notice-dedup-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeProbeModule(): { registry: ModuleRegistry; ctx: () => KernelContext } {
  let modCtx!: KernelContext;
  const probeMod: ModuleManifest = {
    id: 'feed-probe',
    kind: 'feature',
    config: {
      section: 'feedProbe',
      defaultEnabled: true,
      schema: { ownerBy: Type.Optional(Type.Array(OwnerByRule)) },
      resolve: (raw) => raw,
    },
    setup: (k) => {
      modCtx = k;
      return {};
    },
  };
  return {
    registry: new ModuleRegistry([...builtinModules.modules, { manifest: probeMod, origin: 'module' as const }]),
    ctx: () => modCtx,
  };
}

describe('owner notice per-person deduplication and startup fold #WN-9 #ID-10', () => {
  it('groups one owner with local name + channel identity into one person while keeping two owners separate #WN-9 #ID-10', () => {
    // 1. Single owner: channel identity in policy.owners + local name -> one group (local name canonical).
    expect(
      ownerFeedGroups(
        [[{ channel: 'chat-a', channelUserId: 'u_1', principal: 'chat-a:u_1', labels: ['owner'] }]],
        { id: 'alice', labels: ['owner'] },
      ),
    ).toEqual([{ canonical: 'alice', principals: ['alice', 'chat-a:u_1'] }]);

    // 2. Single owner with identities mapping 2 channels to 'alice' + generic local:owner -> 'alice' canonical.
    expect(
      ownerFeedGroups(
        [[
          { channel: 'chat-a', channelUserId: 'u_1', principal: 'alice', labels: ['owner'] },
          { channel: 'chat-b', channelUserId: 'b_1', principal: 'alice', labels: ['owner'] },
        ]],
        { id: 'local:owner', labels: ['owner'] },
      ),
    ).toEqual([{ canonical: 'alice', principals: ['alice', 'local:owner', 'chat-a:u_1', 'chat-b:b_1'] }]);

    // 3. Two distinct owners (Alice with 2 channels + local, Bob with 1 channel) -> two separate groups.
    expect(
      ownerFeedGroups(
        [[
          { channel: 'chat-a', channelUserId: 'u_a', principal: 'alice', labels: ['owner'] },
          { channel: 'chat-b', channelUserId: 'b_a', principal: 'alice', labels: ['owner'] },
          { channel: 'chat-a', channelUserId: 'u_b', principal: 'bob', labels: ['owner'] },
        ]],
        { id: 'alice', labels: ['owner'] },
      ),
    ).toEqual([
      { canonical: 'alice', principals: ['alice', 'chat-a:u_a', 'chat-b:b_a'] },
      { canonical: 'bob', principals: ['bob', 'chat-a:u_b'] },
    ]);

    // 4. Non-owner local.principal is excluded from owner feed groups.
    expect(
      ownerFeedGroups(
        [[{ channel: 'chat-a', channelUserId: 'u_1', principal: 'chat-a:u_1', labels: ['owner'] }]],
        { id: 'guest-local', labels: ['guest'] },
      ),
    ).toEqual([{ canonical: 'chat-a:u_1', principals: ['chat-a:u_1'] }]);
  });

  it('stores one notice per owner person across principals; aio notify, host frame, and human answer all mark it read for every principal #WN-9 #ID-10', async () => {
    const probe = makeProbeModule();
    const w = await daemon({
      moduleRegistry: probe.registry,
      raw: {
        policy: { owners: ['fake:alice'] },
        local: { principal: 'alice', labels: ['owner'] },
        feedProbe: { ownerBy: [{ tenant: 'default' }] },
      },
    });

    const hostOriginChannel: Origin = {
      kind: 'human',
      principal: { id: 'fake:alice', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:feed-probe',
      adapter: 'display-relay',
      by: { tenant: 'default' },
    } as Origin;
    const hostOriginLocal: Origin = {
      kind: 'human',
      principal: { id: 'alice', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:feed-probe',
      adapter: 'display-relay',
      by: { tenant: 'default' },
    } as Origin;

    // Emit one owner notice: wait_notices must hold exactly ONE row, not one per principal.
    const seqs = w.gw.waits.addOwnerNotice('ev:single-1', { code: 'tell', text: 'One notice only', target: 'local:main' }, 'local:main');
    expect(seqs).toHaveLength(1);
    const db = w.gw.waits.dispatcher.registry.db;
    const rawRows = db.prepare("SELECT principal, event_id, read_at FROM wait_notices WHERE event_id = 'ev:single-1'").all() as Array<{ principal: string; event_id: string; read_at: number | null }>;
    expect(rawRows).toHaveLength(1);
    expect(rawRows[0]!.principal).toBe('alice');

    // Both principals and host module see 1 unread notice.
    const hostBefore = await probe.ctx().notices!.read(hostOriginChannel, {});
    expect(hostBefore.ok).toBe(true);
    if (hostBefore.ok) {
      expect(hostBefore.value.unread).toBe(1);
      expect(hostBefore.value.notices.map((n) => n.eventId)).toEqual(['ev:single-1']);
    }

    // Running `aio notify --all` (local principal 'alice') marks it read for ALL principals + host app.
    const cliRes = await cli(['notify', '--all', '--socket', w.config.socketPath, '--json']);
    expect(cliRes.code).toBe(0);
    expect(cliRes.out.trim().split('\n').map((l) => JSON.parse(l).eventId)).toEqual(['ev:single-1']);

    const hostAfter = await probe.ctx().notices!.read(hostOriginChannel, {});
    expect(hostAfter.ok).toBe(true);
    if (hostAfter.ok) {
      expect(hostAfter.value.unread).toBe(0);
      expect(hostAfter.value.notices).toEqual([]);
    }
    expect(w.gw.waits.dispatcher.registry.unread('fake:alice')).toBe(0);
    expect(w.gw.waits.dispatcher.registry.unread('alice')).toBe(0);

    // Reverse direction: host app acks via channel principal -> aio notify sees 0 unread.
    w.gw.waits.addOwnerNotice('ev:single-2', { code: 'tell', text: 'Acked via host', target: 'local:main' }, 'local:main');
    const acked = await probe.ctx().notices!.ack(hostOriginChannel, {});
    expect(acked).toMatchObject({ ok: true, value: { acked: 1, unread: 0 } });
    const hostLocalAfter = await probe.ctx().notices!.read(hostOriginLocal, {});
    expect(hostLocalAfter.ok && hostLocalAfter.value.unread).toBe(0);
    const cliEmpty = await cli(['notify', '--socket', w.config.socketPath, '--json']);
    expect(cliEmpty.code).toBe(0);
    expect(cliEmpty.out.trim()).toBe('');

    // Answering a needs_you request via another principal marks its wait_notices row read for all principals.
    w.gw.waits.dispatcher.registry.add({
      id: 'wt_ans',
      child: { sessionKey: 's:child' },
      waiter: { person: 'fake:alice', route: 'none' },
      events: ['needs_you', 'finished'],
      until: 'end',
      answerBy: 'person',
      madeBy: 'fake:alice',
      state: 'active',
      createdAt: Date.now(),
      cursor: 0,
    });
    w.gw.hub.append('s:child', {
      ts: Date.now(),
      turnId: 't1',
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'request.opened',
        requestId: 'q1',
        kind: 'question',
        title: 'Pick one',
        resolver: { kind: 'human', principals: ['alice', 'fake:alice'], routes: [] },
        allowedDecisions: ['answer', 'deny'],
        questions: [{ id: 'q0', text: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }],
      },
    });
    w.gw.waits.dispatcher.pumpChild('s:child');
    expect(w.gw.waits.dispatcher.registry.unread('alice')).toBe(1);
    expect(w.gw.waits.dispatcher.registry.unread('fake:alice')).toBe(1);

    // Human answers as 'fake:alice' -> needs_you notice is marked read for 'alice' and host app too.
    w.gw.hub.append('s:child', {
      ts: Date.now(),
      turnId: 't1',
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'request.resolved',
        requestId: 'q1',
        decision: { kind: 'answer', answers: { q0: 'A' } },
        by: { kind: 'human', id: 'fake:alice', where: 'fake' },
      },
    });
    expect(w.gw.waits.dispatcher.registry.unread('alice')).toBe(0);
    expect(w.gw.waits.dispatcher.registry.unread('fake:alice')).toBe(0);
    const hostAfterAnswer = await probe.ctx().notices!.read(hostOriginLocal, {});
    expect(hostAfterAnswer.ok && hostAfterAnswer.value.unread).toBe(0);
  });

  it('folds existing duplicated rows in wait_notices at start without re-notifying anyone (preserving read state and index plan) #WN-9 #ID-10', async () => {
    const dir = tmpDir();
    const logPath = join(dir, 'log.sqlite');

    // Seed a pre-upgrade SQLite DB with duplicated wait_notices rows:
    // - 10 notices already marked read under 'alice' (read_at set) and still unread under 'fake:alice' (read_at NULL)
    // - 3 notices unread under BOTH 'alice' and 'fake:alice'
    // - 2 notices only under 'fake:alice' (1 unread, 1 read)
    // - 1 wait-backed unread notice under 'fake:alice'
    const seedDb = new DatabaseSync(logPath);
    const seedReg = new WaitRegistry({ db: seedDb });
    const insFree = seedDb.prepare(
      "INSERT INTO wait_notices (principal, at, wait_id, source, event_id, child, event, final, block, read_at) VALUES (?, ?, NULL, 'notice', ?, 'local:main', 'notice', 0, ?, ?)",
    );
    const insWait = seedDb.prepare(
      "INSERT INTO wait_notices (principal, at, wait_id, source, event_id, child, event, final, block, read_at) VALUES (?, ?, ?, 'wait', ?, 's:w', 'turn', 0, ?, ?)",
    );
    const now = Date.now() - 60_000;
    const block = (text: string) => JSON.stringify({ event: 'notice', code: 'tell', text, target: 'local:main' });
    for (let i = 0; i < 10; i++) {
      insFree.run('fake:alice', now + i, `dup-read:${i}`, block(`read ${i}`), null);
      insFree.run('alice', now + i, `dup-read:${i}`, block(`read ${i}`), now + 1000 + i);
    }
    for (let i = 0; i < 3; i++) {
      insFree.run('fake:alice', now + 100 + i, `dup-unread:${i}`, block(`unread ${i}`), null);
      insFree.run('alice', now + 100 + i, `dup-unread:${i}`, block(`unread ${i}`), null);
    }
    insFree.run('fake:alice', now + 200, 'alias-only-unread', block('alias unread'), null);
    insFree.run('fake:alice', now + 201, 'alias-only-read', block('alias read'), now + 2000);
    insWait.run('fake:alice', now + 202, 'wt_old', 'turn:s:w:t1', JSON.stringify({ event: 'turn.completed', wait: 'wt_old', child: { sessionKey: 's:w' }, status: 'completed', lastText: 'done' }), null);

    // Verify EXPLAIN QUERY PLAN for the alias lookup uses wait_notices_principal (no full-table SCAN).
    const plan = seedDb
      .prepare('EXPLAIN QUERY PLAN SELECT seq, wait_id, event_id, read_at FROM wait_notices WHERE principal = ? ORDER BY seq ASC')
      .all('fake:alice')
      .map((r) => String((r as { detail?: unknown }).detail ?? ''))
      .join(' ');
    expect(plan).toContain('wait_notices_principal');
    expect(plan).not.toMatch(/SCAN wait_notices\b/);

    seedReg.close();
    seedDb.close();

    // Start Gateway on the seeded DB and verify zero re-notifications and exact folded rows.
    const probe = makeProbeModule();
    const liveNotices: WaitNotice[] = [];
    const w = await daemon({
      dir,
      moduleRegistry: probe.registry,
      raw: {
        logPath,
        policy: { owners: ['fake:alice'] },
        local: { principal: 'alice', labels: ['owner'] },
        feedProbe: { ownerBy: [{ tenant: 'default' }] },
      },
    });
    const gw = w.gw;

    const ownerOrigin: Origin = {
      kind: 'human',
      principal: { id: 'fake:alice', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:feed-probe',
      adapter: 'display-relay',
      by: { tenant: 'default' },
    } as Origin;
    const off = probe.ctx().notices!.onChange(ownerOrigin, (n) => liveNotices.push(n));
    cleanups.push(off);

    // Zero re-notifications fired during startup fold.
    expect(liveNotices).toHaveLength(0);

    // Check raw SQLite table: zero rows remain under 'fake:alice'; 16 total unique rows under 'alice' (10+1 read, 3+1+1 unread).
    const db = gw.waits.dispatcher.registry.db;
    const aliasCount = (db.prepare("SELECT COUNT(*) AS n FROM wait_notices WHERE principal = 'fake:alice'").get() as { n: number }).n;
    expect(aliasCount).toBe(0);
    const allRows = db.prepare("SELECT event_id, read_at FROM wait_notices WHERE principal = 'alice' ORDER BY seq ASC").all() as Array<{ event_id: string; read_at: number | null }>;
    expect(allRows).toHaveLength(16);
    const unreadIds = allRows.filter((r) => r.read_at === null).map((r) => r.event_id);
    expect(unreadIds).toEqual(['dup-unread:0', 'dup-unread:1', 'dup-unread:2', 'alias-only-unread', 'turn:s:w:t1']);

    // Host app sees the exact 5 unread notices; none of the 10 already-read rows reappear.
    const hostRead = await probe.ctx().notices!.read(ownerOrigin, {});
    expect(hostRead.ok).toBe(true);
    if (hostRead.ok) {
      expect(hostRead.value.unread).toBe(5);
      expect(hostRead.value.notices.map((n) => n.eventId)).toEqual(unreadIds);
    }

    // Second fold is a no-op (idempotent).
    expect(gw.waits.foldOwners()).toEqual({ folded: 0, rehomed: 0 });
  });

  it('keeps two people who are both owners separate across writes, migration, aio notify, and host frames #WN-9 #ID-10', async () => {
    const dir = tmpDir();
    const logPath = join(dir, 'log.sqlite');

    // Seed pre-existing raw channel rows for both Alice (2 channels) and Bob (1 channel).
    const seedDb = new DatabaseSync(logPath);
    new WaitRegistry({ db: seedDb });
    const insFree = seedDb.prepare(
      "INSERT INTO wait_notices (principal, at, wait_id, source, event_id, child, event, final, block, read_at) VALUES (?, ?, NULL, 'notice', ?, 'local:main', 'notice', 0, ?, ?)",
    );
    const now = Date.now() - 30_000;
    const block = (text: string) => JSON.stringify({ event: 'notice', code: 'tell', text, target: 'local:main' });
    insFree.run('fake:u_alice', now, 'legacy:1', block('legacy'), null);
    insFree.run('other:wx_alice', now, 'legacy:1', block('legacy'), now + 500); // Alice read it on one channel
    insFree.run('fake:u_bob', now, 'legacy:1', block('legacy'), null); // Bob has NOT read it
    seedDb.close();

    const probe = makeProbeModule();
    const w = await daemon({
      dir,
      moduleRegistry: probe.registry,
      raw: {
        logPath,
        policy: { owners: [] },
        identities: [
          { channel: 'fake', channelUserId: 'u_alice', principal: 'alice', labels: ['owner'] },
          { channel: 'other', channelUserId: 'wx_alice', principal: 'alice', labels: ['owner'] },
          { channel: 'fake', channelUserId: 'u_bob', principal: 'bob', labels: ['owner'] },
        ],
        local: { principal: 'alice', labels: ['owner'] },
        feedProbe: { ownerBy: [{ tenant: 'default' }] },
      },
    });

    const aliceOrigin: Origin = {
      kind: 'human',
      principal: { id: 'alice', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:feed-probe',
      adapter: 'display-relay',
      by: { tenant: 'default' },
    } as Origin;
    const bobOrigin: Origin = {
      kind: 'human',
      principal: { id: 'bob', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:feed-probe',
      adapter: 'display-relay',
      by: { tenant: 'default' },
    } as Origin;

    // After startup fold: Alice's legacy:1 is read (0 unread), Bob's legacy:1 is STILL unread (1 unread).
    expect(w.gw.waits.dispatcher.registry.unread('alice')).toBe(0);
    expect(w.gw.waits.dispatcher.registry.unread('bob')).toBe(1);

    // Emit a new owner notice: one row for Alice, one row for Bob (2 rows total).
    const seqs = w.gw.waits.addOwnerNotice('ev:multi-1', { code: 'tell', text: 'Shared alert', target: 'local:main' }, 'local:main');
    expect(seqs).toHaveLength(2);
    expect(w.gw.waits.dispatcher.registry.unread('alice')).toBe(1);
    expect(w.gw.waits.dispatcher.registry.unread('bob')).toBe(2);

    // Alice runs `aio notify` (local principal = 'alice'): acks ONLY Alice; Bob stays at 2 unread.
    const cliAlice = await cli(['notify', '--socket', w.config.socketPath, '--json']);
    expect(cliAlice.code).toBe(0);
    expect(cliAlice.out.trim().split('\n').map((l) => JSON.parse(l).eventId)).toEqual(['ev:multi-1']);
    expect(w.gw.waits.dispatcher.registry.unread('alice')).toBe(0);
    expect(w.gw.waits.dispatcher.registry.unread('bob')).toBe(2);

    // Host app reading/acking as Bob sees Bob's 2 unread notices and acks ONLY Bob.
    const bobRead = await probe.ctx().notices!.read(bobOrigin, {});
    expect(bobRead.ok).toBe(true);
    if (bobRead.ok) {
      expect(bobRead.value.person).toBe('bob');
      expect(bobRead.value.unread).toBe(2);
      expect(bobRead.value.notices.map((n) => n.eventId)).toEqual(['legacy:1', 'ev:multi-1']);
    }
    const bobAck = await probe.ctx().notices!.ack(bobOrigin, {});
    expect(bobAck).toMatchObject({ ok: true, value: { acked: 2, unread: 0 } });

    // Emit another notice: Bob acks via host frame -> Alice still has 1 unread.
    const aliceLive: WaitNotice[] = [];
    const bobLive: WaitNotice[] = [];
    cleanups.push(probe.ctx().notices!.onChange(aliceOrigin, (n) => aliceLive.push(n)));
    cleanups.push(probe.ctx().notices!.onChange(bobOrigin, (n) => bobLive.push(n)));

    w.gw.waits.addOwnerNotice('ev:multi-2', { code: 'tell', text: 'Second alert', target: 'local:main' }, 'local:main');
    await until(() => aliceLive.length === 1 && bobLive.length === 1);
    await probe.ctx().notices!.ack(bobOrigin, {});
    const aliceRead = await probe.ctx().notices!.read(aliceOrigin, {});
    expect(aliceRead.ok && aliceRead.value.unread).toBe(1);
    const bobReadAfter = await probe.ctx().notices!.read(bobOrigin, {});
    expect(bobReadAfter.ok && bobReadAfter.value.unread).toBe(0);

    // An unmatched owner-labeled origin in a 2-owner deployment must never silently read or ack Alice's or Bob's feed.
    const unmatchedOwner: Origin = {
      kind: 'human',
      principal: { id: 'demoted-owner', labels: ['owner'] },
      evidence: 'device_only',
      via: 'test',
      adapter: 'test',
    };
    expect(w.gw.noticesReadOwner(unmatchedOwner, {})).toMatchObject({ ok: false, code: 'bad_request' });
    expect(w.gw.noticesReadOwnerGroups(unmatchedOwner, {})).toMatchObject({ ok: false, code: 'bad_request' });
    expect(w.gw.noticesAckOwner(unmatchedOwner, {})).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('readGroups / onGroupChange / ack(person) read all owner feed groups with attribution and emit live read transitions #WN-9 #ID-10', async () => {
    const probe = makeProbeModule();
    const w = await daemon({
      moduleRegistry: probe.registry,
      raw: {
        policy: { owners: [] },
        identities: [
          { channel: 'fake', channelUserId: 'u_alice', principal: 'alice', labels: ['owner'] },
          { channel: 'fake', channelUserId: 'u_bob', principal: 'bob', labels: ['owner'] },
          { channel: 'fake', channelUserId: 'u_guest', principal: 'guest', labels: ['member'] },
        ],
        local: { principal: 'alice', labels: ['owner'] },
        feedProbe: { ownerBy: [{ tenant: 'default' }] },
      },
    });

    const aliceOrigin: Origin = {
      kind: 'human',
      principal: { id: 'alice', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:feed-probe',
      adapter: 'display-relay',
      by: { tenant: 'default' },
    } as Origin;

    // Seed one notice per owner group + one non-owner notice (which must never leak into owner groups).
    const seqAlice = w.gw.waits.addNotice('alice', 'ev:alice-only', { code: 'tell', text: 'For Alice', target: 'local:main' }, 'local:main')!;
    const seqBob = w.gw.waits.addNotice('bob', 'ev:bob-only', { code: 'tell', text: 'For Bob', target: 'local:main' }, 'local:main')!;
    w.gw.waits.addNotice('guest', 'ev:guest-only', { code: 'tell', text: 'For Guest', target: 'local:main' }, 'local:main');

    const groupEvents: Array<{ person: string; seq: number; read: boolean; eventId: string }> = [];
    cleanups.push(
      probe.ctx().notices!.onGroupChange!(aliceOrigin, ({ person, notice }) => {
        groupEvents.push({ person, seq: notice.seq, read: notice.read, eventId: notice.eventId });
      }),
    );

    // readGroups returns both owner groups in seq order, excludes non-owner 'guest', and supports pagination via after/limit.
    const page1 = await probe.ctx().notices!.readGroups!(aliceOrigin, { limit: 1 });
    expect(page1.ok).toBe(true);
    if (page1.ok) {
      expect(page1.value.groups).toEqual(['alice', 'bob']);
      expect(page1.value.unread).toBe(2);
      expect(page1.value.notices.map((e) => ({ person: e.person, seq: e.notice.seq, eventId: e.notice.eventId }))).toEqual([
        { person: 'alice', seq: seqAlice, eventId: 'ev:alice-only' },
      ]);
    }
    const page2 = await probe.ctx().notices!.readGroups!(aliceOrigin, { after: seqAlice, limit: 10 });
    expect(page2.ok).toBe(true);
    if (page2.ok) {
      expect(page2.value.notices.map((e) => ({ person: e.person, seq: e.notice.seq, eventId: e.notice.eventId }))).toEqual([
        { person: 'bob', seq: seqBob, eventId: 'ev:bob-only' },
      ]);
    }

    // Alice runs `aio notify` (CLI as local principal 'alice'): emits a live read:true transition ONLY for Alice.
    const cliAlice = await cli(['notify', '--socket', w.config.socketPath, '--json']);
    expect(cliAlice.code).toBe(0);
    await until(() => groupEvents.some((e) => e.person === 'alice' && e.seq === seqAlice && e.read === true));
    expect(groupEvents.filter((e) => e.read)).toEqual([{ person: 'alice', seq: seqAlice, read: true, eventId: 'ev:alice-only' }]);

    // readGroups now shows only Bob's unread notice.
    const afterAlice = await probe.ctx().notices!.readGroups!(aliceOrigin, {});
    expect(afterAlice.ok).toBe(true);
    if (afterAlice.ok) {
      expect(afterAlice.value.unread).toBe(1);
      expect(afterAlice.value.notices.map((e) => ({ person: e.person, seq: e.notice.seq }))).toEqual([{ person: 'bob', seq: seqBob }]);
    }

    // Acking a non-owner principal via ack({ person: 'guest' }) is refused.
    expect(await probe.ctx().notices!.ack(aliceOrigin, { person: 'guest' })).toMatchObject({ ok: false, code: 'bad_request' });

    // Acking Bob's group via ack({ person: 'bob', seq: seqBob }) marks Bob read and emits a live read:true transition for Bob.
    const ackBob = await probe.ctx().notices!.ack(aliceOrigin, { person: 'bob', seq: seqBob });
    expect(ackBob).toMatchObject({ ok: true, value: { acked: 1, unread: 0 } });
    await until(() => groupEvents.some((e) => e.person === 'bob' && e.seq === seqBob && e.read === true));

    const afterBoth = await probe.ctx().notices!.readGroups!(aliceOrigin, {});
    expect(afterBoth.ok).toBe(true);
    if (afterBoth.ok) {
      expect(afterBoth.value.unread).toBe(0);
      expect(afterBoth.value.notices).toEqual([]);
    }

    // ackRequestNotice (ackEventIds -> ackEventRead) also emits a live read:true transition on onGroupChange.
    const seqReq = w.gw.waits.addNotice('bob', 'needs_you:s:child:req_live', { code: 'tell', text: 'Needs answer', target: 's:child' }, 's:child')!;
    expect(w.gw.waits.ackRequestNotice('bob', 's:child', 'req_live')).toBe(1);
    await until(() => groupEvents.some((e) => e.person === 'bob' && e.seq === seqReq && e.read === true));
  });
});
