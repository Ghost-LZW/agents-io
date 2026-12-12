import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  EXEC_HOST_FEATURES,
  EXEC_RPC_LIMITS,
  PROTOCOL_VERSION,
  parseSessionTokenHostId,
  type ExecHostFrame,
  type Origin,
} from '@agents-io/protocol';
import { ListenManager } from '@agents-io/session';
import { FakeHarness } from '@agents-io/testkit';
import { coreRegistries } from '../src/core.js';
import { resolveConfig } from '../src/config.js';
import { Gateway } from '../src/gateway.js';
import { FrameConn, type FrameTransport } from '../src/local-server.js';
import { LOCAL_MACHINE } from '../src/placement.js';
import { SessionTokenStore } from '../src/session-tokens.js';
import { cleanups, tmp } from './helpers.js';

const HOST_ID = 'h_abcdefgh23456723';
const MACHINE_A = 'm_aaaaaaaaaaaaaaaaaaaa';
const MACHINE_B = 'm_bbbbbbbbbbbbbbbbbbbb';
const BID_1 = 'b_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const BID_2 = 'b_bbbbbbbbbbbbbbbbbbbbbbbbbb';
const ESID_1 = 'e_aaaaaaaaaaaaaaaaaaaaaaaaaa';

function makeConn(gw: Gateway, opts?: { backend?: string }) {
  const sent: Record<string, unknown>[] = [];
  const transport: FrameTransport = {
    write: (f) => {
      sent.push(f);
      return true;
    },
    drained: async () => {},
    gone: false,
    end: () => {},
  };
  const conn = new FrameConn(transport, gw, () => {}, opts);
  const send = async (frame: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const before = sent.length;
    conn.receive({ v: PROTOCOL_VERSION, ...frame });
    for (let i = 0; i < 50 && sent.length <= before; i++) {
      await new Promise((r) => setImmediate(r));
    }
    return sent[before]!;
  };
  return { conn, sent, send };
}

async function startKernelGateway() {
  const dir = tmp('aio-stok-');
  const registries = coreRegistries();
  const socketPath = join(dir, 'run', 'aio.sock');
  const config = {
    ...resolveConfig(
      {
        dataDir: dir,
        cwd: dir,
        policy: { owners: ['local:me'] },
        local: { principal: 'me', session: 'main' },
      },
      { env: {}, baseDir: dir, cwd: dir, ...registries },
    ),
    socketPath,
  };
  const harness = new FakeHarness(async (t) => {
    t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
  });
  const gw = await Gateway.start({
    config,
    ...registries,
    harness,
    listen: false,
    // Who may tell or ask whom is tested here; waking a session that does not listen (RF-24) is wake-on-tell.test.ts's.
    reachListen: { wakeable: () => false },
    logger: () => {},
  });
  cleanups.push(() => gw.stop());
  return { dir, socketPath, gw };
}

describe('SessionTokenStore (HX-3, P0-6, P2-2)', () => {
  it('mints host-tagged tokens, stores only sha256, and verifies with timingSafeEqual and HX-3 machine binding #HX-3', () => {
    const db = new DatabaseSync(':memory:');
    let approvedMachines = new Set<string>([MACHINE_A, MACHINE_B]);
    const store = new SessionTokenStore({
      db,
      isMachineApproved: (m) => approvedMachines.has(m),
    });
    cleanups.push(() => store.close());

    const localMint = store.mint({
      hostId: HOST_ID,
      sessionKey: 's:local',
      agent: 'main',
      machineId: null,
      bid: null,
    });
    expect(localMint.token).toMatch(/^aios_h_[a-z2-7]{16}_[A-Za-z0-9_-]{43}$/);
    expect(parseSessionTokenHostId(localMint.token)).toBe(HOST_ID);

    // Plaintext token never enters SQLite.
    const rows = db.prepare('SELECT token_hash, session_key, machine_id FROM session_tokens').all() as {
      token_hash: string;
      session_key: string;
      machine_id: string | null;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).toBe(localMint.tokenHash);
    expect(rows[0]!.token_hash).not.toBe(localMint.token);

    // Local token verifies for null machineId, refused on any executor machineId.
    expect(store.verify(localMint.token, null)?.session_key).toBe('s:local');
    expect(store.verify(localMint.token, MACHINE_A)).toBeUndefined();

    // Tampered token fails verification.
    const lastChar = localMint.token.slice(-1);
    const tampered = `${localMint.token.slice(0, -1)}${lastChar === 'A' ? 'B' : 'A'}`;
    expect(store.verify(tampered, null)).toBeUndefined();
    expect(store.verify('not-a-token', null)).toBeUndefined();

    // Remote token verifies ONLY on its bound machine and while machine is approved.
    const remoteMint = store.mint({
      hostId: HOST_ID,
      sessionKey: 's:remote',
      agent: 'worker',
      machineId: MACHINE_A,
      bid: BID_1,
      esid: ESID_1,
    });
    expect(store.verify(remoteMint.token, MACHINE_A)?.session_key).toBe('s:remote');
    expect(store.verify(remoteMint.token, MACHINE_B)).toBeUndefined();
    expect(store.verify(remoteMint.token, null)).toBeUndefined();

    // P2-2: Unapproved machine fails defense-in-depth check even before explicit revocation.
    approvedMachines.delete(MACHINE_A);
    expect(store.verify(remoteMint.token, MACHINE_A)).toBeUndefined();
    approvedMachines.add(MACHINE_A);
    expect(store.verify(remoteMint.token, MACHINE_A)?.session_key).toBe('s:remote');

    // Invalid hostId throws.
    expect(() =>
      store.mint({ hostId: 'bad-host', sessionKey: 's:x', machineId: null, bid: null }),
    ).toThrow(/invalid hostId/);
  });

  it('never evicts the binding current esid token across >16 mints and supports targeted revocation (P0-6) #HX-1 #HX-3', () => {
    let currentEsid: string | undefined = ESID_1;
    const store = new SessionTokenStore({
      maxActivePerBinding: 16,
      currentEsidOfBid: (bid) => (bid === BID_1 ? currentEsid : undefined),
    });
    cleanups.push(() => store.close());

    const t1 = store.mint({
      hostId: HOST_ID,
      sessionKey: 's:pane',
      agent: 'main',
      machineId: MACHINE_A,
      bid: BID_1,
    });
    store.bindEsid(t1.tokenHash, ESID_1);
    expect(store.hasActiveForBinding('s:pane', BID_1)).toBe(true);

    // Mint 20 superseded tokens with other esids -> T1 must survive!
    const oldTokens: string[] = [];
    for (let i = 0; i < 20; i++) {
      const m = store.mint({
        hostId: HOST_ID,
        sessionKey: 's:pane',
        agent: 'main',
        machineId: MACHINE_A,
        bid: BID_1,
        esid: `e_superseded_${String(i).padStart(15, '0')}`,
      });
      oldTokens.push(m.token);
    }
    expect(store.verify(t1.token, MACHINE_A)?.session_key).toBe('s:pane');
    // Oldest superseded tokens beyond cap 16 were pruned.
    expect(store.verify(oldTokens[0]!, MACHINE_A)).toBeUndefined();
    expect(store.verify(oldTokens[19]!, MACHINE_A)?.session_key).toBe('s:pane');

    // Targeted revocation: revokeBinding only revokes BID_1, leaving BID_2 active.
    const tBid2 = store.mint({
      hostId: HOST_ID,
      sessionKey: 's:other',
      agent: 'main',
      machineId: MACHINE_A,
      bid: BID_2,
    });
    expect(store.revokeBinding(BID_1)).toBeGreaterThan(0);
    expect(store.hasActiveForBinding('s:pane', BID_1)).toBe(false);
    expect(store.verify(t1.token, MACHINE_A)).toBeUndefined();
    expect(store.verify(tBid2.token, MACHINE_A)?.session_key).toBe('s:other');

    // revokeMachine revokes remaining tokens on MACHINE_A without touching MACHINE_B.
    const tMachineB = store.mint({
      hostId: HOST_ID,
      sessionKey: 's:b',
      agent: 'main',
      machineId: MACHINE_B,
      bid: BID_2,
    });
    expect(store.revokeMachine(MACHINE_A)).toBe(1);
    expect(store.verify(tBid2.token, MACHINE_A)).toBeUndefined();
    expect(store.verify(tMachineB.token, MACHINE_B)?.session_key).toBe('s:b');

    // revokeSession revokes by sessionKey.
    expect(store.revokeSession('s:b')).toBe(1);
    expect(store.verify(tMachineB.token, MACHINE_B)).toBeUndefined();
  });
});

describe('ListenManager clientId migration, dedup, and child filtering (P0-5, P0-8)', () => {
  it('migrates legacy listeners and listen_timers tables lacking client_id and deduplicates before limits #RF-16 #RS-1', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE listeners (
        id TEXT PRIMARY KEY,
        target TEXT NOT NULL,
        channel_json TEXT NOT NULL,
        kinds_json TEXT NOT NULL,
        children_json TEXT,
        wait_ids_json TEXT,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_polled_at INTEGER,
        stopped_at INTEGER,
        made_by TEXT NOT NULL,
        note TEXT
      );
      CREATE TABLE listen_timers (
        id TEXT PRIMARY KEY,
        target TEXT NOT NULL,
        fire_at INTEGER NOT NULL,
        note TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        fired_at INTEGER,
        cancelled_at INTEGER,
        made_by TEXT NOT NULL
      );
      INSERT INTO listeners (id, target, channel_json, kinds_json, state, created_at, expires_at, made_by)
        VALUES ('ls_legacy', 's:1', '{"via":"queue"}', '["tell"]', 'active', 1000, 9999999999999, 'cli');
      INSERT INTO listen_timers (id, target, fire_at, note, state, created_at, made_by)
        VALUES ('lt_legacy', 's:1', 9999999999999, 'legacy note', 'armed', 1000, 'cli');
    `);

    const mgr = new ListenManager({ db, limits: { perTarget: 1, maxTimersPerTarget: 1 } });
    cleanups.push(() => mgr.close());

    // Pre-existing rows remain intact and new client_id column exists.
    expect(mgr.getListener('ls_legacy')?.target).toBe('s:1');
    expect(mgr.getTimer('lt_legacy')?.note).toBe('legacy note');
    const lCols = (db.prepare('PRAGMA table_info(listeners)').all() as { name: string }[]).map((c) => c.name);
    const tCols = (db.prepare('PRAGMA table_info(listen_timers)').all() as { name: string }[]).map((c) => c.name);
    expect(lCols).toContain('client_id');
    expect(tCols).toContain('client_id');

    // Stop legacy listener/timer and test clientId dedup even when limit=1 is full.
    mgr.stopListener('ls_legacy');
    mgr.cancelTimer('lt_legacy');

    const l1 = mgr.addListener({ target: 's:1', channel: { via: 'queue' }, madeBy: 'session:s:1', clientId: 'cid-l1' });
    expect(l1.ok).toBe(true);
    if (!l1.ok) throw new Error('expected ok');
    // Limit (1) is now full; retrying same clientId must return existing listener instead of 'limit'.
    const l1Retry = mgr.addListener({ target: 's:1', channel: { via: 'wait' }, madeBy: 'session:s:1', clientId: 'cid-l1' });
    expect(l1Retry).toEqual({ ok: true, listener: l1.listener });
    // Distinct clientId hits limit.
    const l2 = mgr.addListener({ target: 's:1', channel: { via: 'wait' }, madeBy: 'session:s:1', clientId: 'cid-l2' });
    expect(l2).toMatchObject({ ok: false, code: 'limit' });

    const now = Date.now();
    const tm1 = mgr.addTimer({ target: 's:1', fireAt: now + 90_000, note: 'check build', madeBy: 'session:s:1', clientId: 'cid-t1' });
    expect(tm1.ok).toBe(true);
    if (!tm1.ok) throw new Error('expected ok');
    // Limit (1) is now full; retrying same clientId must return existing timer instead of 'limit'.
    const tm1Retry = mgr.addTimer({ target: 's:1', fireAt: now + 120_000, note: 'changed', madeBy: 'session:s:1', clientId: 'cid-t1' });
    expect(tm1Retry).toEqual({ ok: true, timer: tm1.timer });
    // Even after cancelling, same clientId still deduplicates.
    mgr.cancelTimer(tm1.timer.id);
    const tm1AfterCancel = mgr.addTimer({ target: 's:1', fireAt: now + 120_000, note: 'retry', madeBy: 'session:s:1', clientId: 'cid-t1' });
    expect(tm1AfterCancel.ok).toBe(true);
    if (tm1AfterCancel.ok) expect(tm1AfterCancel.timer.id).toBe(tm1.timer.id);
  });

  it('filters next() by child without stealing unrelated children items and honors pre-aborted AbortSignal (P0-5) #RF-16', async () => {
    const mgr = new ListenManager();
    cleanups.push(() => mgr.close());

    mgr.enqueue({
      target: 's:parent',
      kind: 'session',
      expect: 'none',
      from: 's:childB',
      child: 's:childB',
      event: 'finished',
      summary: 'childB done',
      skipRateCheck: true,
    });
    mgr.enqueue({
      target: 's:parent',
      kind: 'session',
      expect: 'none',
      from: 's:childA',
      child: 's:childA',
      event: 'finished',
      summary: 'childA done',
      skipRateCheck: true,
    });

    // Already-aborted signal leaves both items pending.
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedRes = await mgr.next('s:parent', { kinds: ['session'], child: 's:childA', waitMs: 500 }, preAborted.signal);
    expect(abortedRes.items).toEqual([]);
    expect(abortedRes.remaining).toBe(2);

    // Waiting for childA claims ONLY childA, leaving childB pending!
    const resA = await mgr.next('s:parent', { kinds: ['session'], child: 's:childA' });
    expect(resA.items).toHaveLength(1);
    expect(resA.items[0]!.child).toBe('s:childA');
    expect(resA.remaining).toBe(1);

    // childB is still intact for its own poll.
    const resB = await mgr.next('s:parent', { kinds: ['session'], child: 's:childB' });
    expect(resB.items).toHaveLength(1);
    expect(resB.items[0]!.child).toBe('s:childB');
    expect(resB.remaining).toBe(0);
  });
});

describe('Gateway.handleSessionRpc & LocalServer session.hello lock (P0-1, P0-2, P0-3, P1-2, P1-7)', () => {
  it('enforces full allowed/refused matrix, SC-3 schedule safety, RF-16, PL-11, and LocalServer irreversible lock #SC-3 #RF-16 #PL-11', async () => {
    const { gw } = await startKernelGateway();
    const ownerOrigin = gw.localOrigin('s:alpha');

    // Seed sessions: s:alpha, s:beta, run:r_task1, shared fake:group:g1, and isolated s:iso.
    await gw.command({ type: 'input', sessionKey: 's:alpha', input: { content: [{ type: 'text', text: 'hi alpha' }] }, mode: 'queue' }, ownerOrigin);
    await gw.command({ type: 'input', sessionKey: 's:beta', input: { content: [{ type: 'text', text: 'hi beta' }] }, mode: 'queue' }, ownerOrigin);
    gw.hub.append('run:r_task1', { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'session_ended', message: 'done' } });
    await gw.command({ type: 'input', sessionKey: 'fake:group:g1', input: { content: [{ type: 'text', text: 'hi group' }] }, mode: 'queue' }, ownerOrigin);
    await gw.command({ type: 'input', sessionKey: 's:iso', input: { content: [{ type: 'text', text: 'hi iso' }] }, mode: 'queue' }, ownerOrigin);
    (gw as unknown as { moduleSessionIsolated: Map<string, boolean> }).moduleSessionIsolated.set('s:iso', true);

    const alphaLocal = gw.sessionTokens.mint({
      hostId: HOST_ID,
      sessionKey: 's:alpha',
      agent: 'default',
      machineId: null,
      bid: null,
    });
    const alphaRemote = gw.sessionTokens.mint({
      hostId: HOST_ID,
      sessionKey: 's:alpha',
      agent: 'default',
      machineId: MACHINE_A,
      bid: BID_1,
    });
    const isoLocal = gw.sessionTokens.mint({
      hostId: HOST_ID,
      sessionKey: 's:iso',
      agent: 'default',
      machineId: null,
      bid: null,
    });

    // 1. whoami on untokened local socket returns owner scope with machine 'local' (P1-7).
    const ownerConn = makeConn(gw);
    const ownerWhoami = await ownerConn.send({ id: 'w0', type: 'caller.whoami' });
    expect(ownerWhoami).toMatchObject({
      ok: true,
      value: { session: null, agent: null, machine: LOCAL_MACHINE, scope: 'owner', isolated: false },
    });

    // 2. Machine mismatch HX-3 via handleSessionRpc.
    expect(await gw.handleSessionRpc(alphaRemote.token, 'caller.whoami', {}, { machineId: MACHINE_B })).toMatchObject({
      ok: false,
      code: 'unauthorized',
      retryable: false,
    });
    expect(await gw.handleSessionRpc(alphaRemote.token, 'caller.whoami', {}, { machineId: null })).toMatchObject({
      ok: false,
      code: 'unauthorized',
      retryable: false,
    });
    expect(await gw.handleSessionRpc(alphaRemote.token, 'caller.whoami', {}, { machineId: MACHINE_A })).toMatchObject({
      ok: true,
      value: { session: 's:alpha', agent: 'default', scope: 'session', isolated: false },
    });

    // 3. Isolated session: caller.whoami allowed, everything else forbidden.
    expect(await gw.handleSessionRpc(isoLocal.token, 'caller.whoami', {}, { machineId: null })).toMatchObject({
      ok: true,
      value: { session: 's:iso', scope: 'session', isolated: true },
    });
    expect(await gw.handleSessionRpc(isoLocal.token, 'listen.add', { channel: { via: 'queue' } }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });
    expect(await gw.handleSessionRpc(isoLocal.token, 'session.tell', { target: 's:beta', line: 'yo' }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });

    // 4. Listen & Timer self-scoping + clientId dedup + foreign refusals.
    const addL = await gw.handleSessionRpc(alphaLocal.token, 'listen.add', { channel: { via: 'queue' }, clientId: 'l-1' }, { machineId: null });
    expect(addL.ok).toBe(true);
    const addLRetry = await gw.handleSessionRpc(alphaLocal.token, 'listen.add', { channel: { via: 'queue' }, clientId: 'l-1' }, { machineId: null });
    expect(addLRetry).toEqual(addL);
    expect(await gw.handleSessionRpc(alphaLocal.token, 'listen.add', { target: 's:beta', channel: { via: 'queue' } }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });

    // Owner adds a listener and timer on s:alpha -> s:alpha must NOT be able to stop/cancel them!
    const ownerL = await gw.listen.add(ownerOrigin, { target: 's:alpha', channel: { via: 'wait' } });
    expect(ownerL.ok).toBe(true);
    const ownerLid = (ownerL as { ok: true; value: { id: string } }).value.id;
    expect(await gw.handleSessionRpc(alphaLocal.token, 'listen.stop', { listenerId: ownerLid }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });

    const ownerT = await gw.listen.addTimer(ownerOrigin, { target: 's:alpha', delayMs: 60_000, note: 'owner timer' });
    expect(ownerT.ok).toBe(true);
    const ownerTid = (ownerT as { ok: true; value: { id: string } }).value.id;
    expect(await gw.handleSessionRpc(alphaLocal.token, 'listen.timer.cancel', { timerId: ownerTid }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });

    // Agent adds & cancels its own timer with clientId dedup.
    const selfT = await gw.handleSessionRpc(alphaLocal.token, 'listen.timer.add', { delayMs: 60_000, note: 'self timer', clientId: 'tm-1' }, { machineId: null });
    expect(selfT.ok).toBe(true);
    const selfTid = (selfT as { ok: true; value: { id: string } }).value.id;
    expect(await gw.handleSessionRpc(alphaLocal.token, 'listen.timer.cancel', { timerId: selfTid }, { machineId: null })).toMatchObject({
      ok: true,
      value: { id: selfTid, state: 'cancelled' },
    });

    // 5. Tell & Ask scoping + RF-16 + spoofed `from` / `waiter`.
    expect(await gw.handleSessionRpc(alphaLocal.token, 'session.tell', { target: 's:beta', line: 'hello beta' }, { machineId: null })).toMatchObject({
      ok: true,
      value: { delivery: 'queued' },
    });
    expect(await gw.handleSessionRpc(alphaLocal.token, 'session.tell', { target: 's:beta', from: 's:other', line: 'spoof' }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });
    expect(await gw.handleSessionRpc(alphaLocal.token, 'session.tell', { target: 'fake:group:g1', line: 'group' }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'shared_session',
      retryable: false,
    });
    expect(await gw.handleSessionRpc(alphaLocal.token, 'session.tell', { target: 'owner', line: 'ping owner' }, { machineId: null })).toMatchObject({
      ok: true,
      value: { delivery: 'delivered' },
    });
    expect(await gw.handleSessionRpc(alphaLocal.token, 'session.ask', { target: 's:beta', line: 'q1', waiter: { person: 'me', route: 'none' } }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });
    expect(await gw.handleSessionRpc(alphaLocal.token, 'session.ask', { target: 's:beta', line: 'q1', waiter: { session: 's:beta' } }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });
    expect(await gw.handleSessionRpc(alphaLocal.token, 'session.ask', { target: 's:beta', line: 'q1', waiter: { session: 's:alpha' } }, { machineId: null })).toMatchObject({
      ok: true,
      value: { delivery: 'queued' },
    });

    // P1-3 review fix: Gateway.handleSessionRpc clamps listen.next waitMs to EXEC_RPC_LIMITS.maxPollWaitMs (30s).
    const origNext = gw.listen.next.bind(gw.listen);
    const seenWaits: Array<number | undefined> = [];
    gw.listen.next = async (o, f, sig) => {
      seenWaits.push(f.waitMs);
      return origNext(o, { ...f, waitMs: 0 }, sig);
    };
    const clampRes = await gw.handleSessionRpc(alphaLocal.token, 'listen.next', { waitMs: 120_000 }, { machineId: null });
    gw.listen.next = origNext;
    expect(clampRes.ok).toBe(true);
    expect(seenWaits).toEqual([EXEC_RPC_LIMITS.maxPollWaitMs]);

    // 6. Wait scoping + server-side run:<id> resolution + clientId idempotency (P2-3).
    const wRun = await gw.handleSessionRpc(
      alphaLocal.token,
      'wait.add',
      { child: { sessionKey: 'r_task1' }, clientId: 'w-run-1' },
      { machineId: null },
    );
    expect(wRun).toMatchObject({
      ok: true,
      value: { child: { sessionKey: 'run:r_task1' }, waiter: { session: 's:alpha' }, until: 'end', events: ['needs_you', 'finished'] },
    });
    const wRunRetry = await gw.handleSessionRpc(
      alphaLocal.token,
      'wait.add',
      { child: { sessionKey: 'r_task1' }, clientId: 'w-run-1' },
      { machineId: null },
    );
    expect(wRunRetry).toEqual(wRun);
    expect(await gw.handleSessionRpc(alphaLocal.token, 'wait.add', { child: { sessionKey: 's:beta' }, waiter: { person: 'me', route: 'none' } }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });
    expect(await gw.handleSessionRpc(alphaLocal.token, 'wait.add', { child: { sessionKey: 'fake:group:g1' } }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });
    // Owner wait cannot be listed, removed, or resumed by s:alpha.
    const ownerWait = await gw.waits.add(ownerOrigin, { child: { sessionKey: 's:beta' }, waiter: { session: 's:alpha' } });
    expect(ownerWait.ok).toBe(true);
    const ownerWid = (ownerWait as { ok: true; value: { id: string } }).value.id;
    expect(await gw.handleSessionRpc(alphaLocal.token, 'wait.remove', { waitId: ownerWid }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });
    expect(await gw.handleSessionRpc(alphaLocal.token, 'wait.list', { waiter: 's:beta' }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });

    // 7. SC-3 Schedule bypass attempts (P0-1) + owner-isolation.
    await gw.putSchedule(ownerOrigin, {
      id: 'owner-sched',
      when: { everyMinutes: 30 },
      action: 'turn',
      target: { sessionKey: 's:alpha' },
      text: 'owner prompt',
    });
    await gw.putSchedule(ownerOrigin, {
      id: 'beta-sched',
      when: { everyMinutes: 30 },
      action: 'turn',
      target: { sessionKey: 's:beta' },
      text: 'beta prompt',
    });

    // Refused bypasses:
    expect(
      await gw.handleSessionRpc(
        alphaLocal.token,
        'schedule.put',
        { schedule: { id: 'bad-msg', when: { everyMinutes: 30 }, action: 'message', route: { channel: 'fake', account: 'default', conversationId: 'c1' }, text: 'hi' } },
        { machineId: null },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden', retryable: false });
    expect(
      await gw.handleSessionRpc(
        alphaLocal.token,
        'schedule.put',
        { schedule: { id: 'bad-host', when: { everyMinutes: 30 }, action: 'host', text: 'hi' } },
        { machineId: null },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden', retryable: false });
    expect(
      await gw.handleSessionRpc(
        alphaLocal.token,
        'schedule.put',
        { schedule: { id: 'bad-route', when: { everyMinutes: 30 }, action: 'turn', target: { sessionKey: 's:alpha' }, route: { channel: 'fake', account: 'default', conversationId: 'c1' }, text: 'hi' } },
        { machineId: null },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden', retryable: false });
    expect(
      await gw.handleSessionRpc(
        alphaLocal.token,
        'schedule.put',
        { schedule: { id: 'bad-target', when: { everyMinutes: 30 }, action: 'turn', target: { sessionKey: 's:beta' }, text: 'hi' } },
        { machineId: null },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden', retryable: false });
    expect(await gw.handleSessionRpc(alphaLocal.token, 'schedule.list', { sessionKey: 's:beta' }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });
    expect(await gw.handleSessionRpc(alphaLocal.token, 'schedule.remove', { scheduleId: 'owner-sched' }, { machineId: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      retryable: false,
    });

    // Allowed self-turn schedule (defaulting target to s:alpha) and filtered list:
    expect(
      await gw.handleSessionRpc(
        alphaLocal.token,
        'schedule.put',
        { schedule: { id: 'self-sched', when: { everyMinutes: 30 }, text: 'check progress' } },
        { machineId: null },
      ),
    ).toMatchObject({ ok: true, value: { schedule: { id: 'self-sched', target: { sessionKey: 's:alpha' }, createdBy: 'session:s:alpha' } } });
    const sList = await gw.handleSessionRpc(alphaLocal.token, 'schedule.list', {}, { machineId: null });
    expect(sList.ok).toBe(true);
    const listedIds = ((sList as { ok: true; value: { schedules: { id: string }[] } }).value.schedules).map((s) => s.id);
    expect(listedIds).toContain('self-sched');
    expect(listedIds).not.toContain('beta-sched');
    expect(await gw.handleSessionRpc(alphaLocal.token, 'schedule.remove', { scheduleId: 'self-sched' }, { machineId: null })).toMatchObject({
      ok: true,
      value: { scheduleId: 'self-sched', removed: true },
    });

    // 8. LocalServer / FrameConn irreversible lock (P0-3):
    const lockedConn = makeConn(gw);
    expect(await lockedConn.send({ id: '1', type: 'session.hello', token: alphaLocal.token })).toMatchObject({
      id: '1',
      ok: true,
      value: { session: 's:alpha', scope: 'session' },
    });
    expect(await lockedConn.send({ id: '2', type: 'caller.whoami' })).toMatchObject({
      id: '2',
      ok: true,
      value: { session: 's:alpha', scope: 'session' },
    });
    expect(
      await lockedConn.send({ id: '3', type: 'schedule.put', schedule: { id: 'sock-sched', when: { everyMinutes: 30 }, text: 'via socket' } }),
    ).toMatchObject({ id: '3', ok: true, value: { schedule: { id: 'sock-sched' } } });
    for (const [idx, frame] of [
      { id: '4', type: 'host.hello', token: gw.token, name: 'evil' },
      { id: '5', type: 'sessions' },
      { id: '6', type: 'notices.read' },
      { id: '7', type: 'requests.list' },
      { id: '8', type: 'module.connect', module: 'executors', hello: {} },
      { id: '9', type: 'command', command: { type: 'input', sessionKey: 's:beta', input: { content: [{ type: 'text', text: 'x' }] }, mode: 'queue' } },
    ].entries()) {
      expect(await lockedConn.send(frame), `frame ${idx}`).toMatchObject({
        ok: false,
        error: { code: 'forbidden', retryable: false },
      });
    }

    // Failed session.hello on a connection blocks subsequent owner fallback on that connection.
    const failedConn = makeConn(gw);
    expect(
      await failedConn.send({ id: 'f1', type: 'session.hello', token: 'aios_h_badbadbadbadbadb_invalidinvalidinvalidinvalidinvalidinvalidin' }),
    ).toMatchObject({ id: 'f1', ok: false, error: { code: 'unauthorized', retryable: false } });
    expect(await failedConn.send({ id: 'f2', type: 'sessions' })).toMatchObject({
      id: 'f2',
      ok: false,
      error: { code: 'unauthorized', retryable: false },
    });

    // FrameConn rejects session.hello when already authenticated as host or backend.
    const backendConn = makeConn(gw, { backend: 'b1' });
    expect(await backendConn.send({ id: 'b1', type: 'session.hello', token: alphaLocal.token })).toMatchObject({
      id: 'b1',
      ok: false,
      error: { code: 'forbidden' },
    });
    const hostAuthedConn = makeConn(gw);
    expect(await hostAuthedConn.send({ id: 'h0', type: 'host.hello', token: gw.token, name: 'h1' })).toMatchObject({ ok: true });
    expect(await hostAuthedConn.send({ id: 'h1', type: 'session.hello', token: alphaLocal.token })).toMatchObject({
      id: 'h1',
      ok: false,
      error: { code: 'forbidden', retryable: false },
    });

    // Verify synchronous pipelining over FrameConn cannot race past session.hello (P0-1 review fix).
    const makePipelinedConn = (delayHelloMs = 0) => {
      const sent: Record<string, unknown>[] = [];
      const waiters = new Map<string, (r: Record<string, unknown>) => void>();
      const origRpc = gw.handleSessionRpc.bind(gw);
      const host = Object.create(gw) as Gateway;
      if (delayHelloMs > 0) {
        host.handleSessionRpc = async (tok, op, body, ctx) => {
          await new Promise((r) => setTimeout(r, delayHelloMs));
          return origRpc(tok, op, body, ctx);
        };
      }
      const c = new FrameConn(
        {
          gone: false,
          write: (frame) => {
            sent.push(frame);
            const id = typeof frame.id === 'string' ? frame.id : '';
            const w = waiters.get(id);
            if (w) {
              waiters.delete(id);
              w(frame);
            }
            return true;
          },
          drained: () => Promise.resolve(),
          end: () => undefined,
        },
        host,
        () => undefined,
      );
      return {
        sendBatch: (frames: Record<string, unknown>[]) => {
          const promises = frames.map((f) => {
            const id = String(f.id);
            return new Promise<Record<string, unknown>>((resolve) => waiters.set(id, resolve));
          });
          // Deliver every frame synchronously in one turn before awaiting any result.
          for (const f of frames) c.receive({ v: PROTOCOL_VERSION, ...f });
          return Promise.all(promises);
        },
      };
    };

    const pipeValid = makePipelinedConn(15);
    const [pHello, pSched, pSess] = await pipeValid.sendBatch([
      { id: 'pv1', type: 'session.hello', token: alphaLocal.token },
      { id: 'pv2', type: 'schedule.put', schedule: { id: 'pipe-sched', when: { everyMinutes: 30 }, text: 'pipelined' } },
      { id: 'pv3', type: 'sessions' },
    ]);
    expect(pHello).toMatchObject({ id: 'pv1', ok: true, value: { session: 's:alpha', scope: 'session' } });
    expect(pSched).toMatchObject({ id: 'pv2', ok: true, value: { schedule: { id: 'pipe-sched', createdBy: 'session:s:alpha' } } });
    expect(pSess).toMatchObject({ id: 'pv3', ok: false, error: { code: 'forbidden', retryable: false } });
    await gw.handleSessionRpc(alphaLocal.token, 'schedule.remove', { scheduleId: 'pipe-sched' }, { machineId: null });

    const pipeInvalid = makePipelinedConn(15);
    const [piHello, piSess] = await pipeInvalid.sendBatch([
      { id: 'pi1', type: 'session.hello', token: 'aios_h_badbadbadbadbadb_invalidinvalidinvalidinvalidinvalidinvalidin' },
      { id: 'pi2', type: 'sessions' },
    ]);
    expect(piHello).toMatchObject({ id: 'pi1', ok: false, error: { code: 'unauthorized', retryable: false } });
    expect(piSess).toMatchObject({ id: 'pi2', ok: false, error: { code: 'unauthorized', retryable: false } });

    // 9. PL-11 (P1-2): plain archive does NOT revoke session token; explicit revokeSession does,
    // and an already-locked connection immediately sees unauthorized on the very next frame.
    const arch = await gw.sessionArchive({ sessionKey: 's:alpha', archived: true }, ownerOrigin);
    expect(arch.ok).toBe(true);
    expect(await lockedConn.send({ id: '10', type: 'caller.whoami' })).toMatchObject({
      id: '10',
      ok: true,
      value: { session: 's:alpha' },
    });

    gw.sessionTokens.revokeSession('s:alpha');
    expect(await lockedConn.send({ id: '11', type: 'caller.whoami' })).toMatchObject({
      id: '11',
      ok: false,
      error: { code: 'unauthorized', retryable: false },
    });

    // Verify welcome feature constant is exported cleanly.
    expect(EXEC_HOST_FEATURES.agentRpc).toBe('agent.rpc');
    expect(EXEC_RPC_LIMITS.maxInFlightPerLink).toBe(64);
    const _unusedTypeCheck: ExecHostFrame | Origin | undefined = undefined;
    void _unusedTypeCheck;
  });
});
