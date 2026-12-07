import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { formatListenLine, LISTEN_LIMITS, type ListenItem } from '@agents-io/protocol';
import { ListenManager, SqliteSessionLog, WaitDispatcher, WaitRegistry, Hub, waitNoticeLine } from '../src/index.js';

const dirs: string[] = [];
function tempDb(): string {
  const d = mkdtempSync(join(tmpdir(), 'aio-listen-test-'));
  dirs.push(d);
  return join(d, 'test.sqlite');
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('WaitRegistry wait-free notices & session waiters (WN-9)', () => {
  it('migrates legacy wait_notices with NOT NULL wait_id and persists wait-free feed rows across restarts #WN-9', () => {
    const file = tempDb();
    // Create a legacy wait_notices table (wait_id NOT NULL, no source column).
    const raw = new DatabaseSync(file);
    raw.exec(`
      CREATE TABLE waits (id TEXT PRIMARY KEY, child TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE wait_delivered (wait_id TEXT NOT NULL, event_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (wait_id, event_id)) WITHOUT ROWID;
      CREATE TABLE wait_notices (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, principal TEXT NOT NULL, at INTEGER NOT NULL,
        wait_id TEXT NOT NULL, event_id TEXT NOT NULL, child TEXT NOT NULL, event TEXT NOT NULL,
        final INTEGER NOT NULL, block TEXT NOT NULL, read_at INTEGER,
        UNIQUE (wait_id, event_id)
      );
      INSERT INTO wait_notices (principal, at, wait_id, event_id, child, event, final, block)
        VALUES ('owner1', 1000, 'wt_old', 'ended:s1:1', 's1', 'finished', 1, '{"event":"agent.finished","wait":"wt_old","child":{"sessionKey":"s1"},"status":"completed"}');
    `);
    raw.close();

    // Open with WaitRegistry: migrates additively without losing legacy row.
    const r1 = new WaitRegistry({ path: file, now: () => 2000 });
    const seq1 = r1.putNotice('owner1', 'consent:p1:1', { code: 'listen.consent.granted', text: 'Consent granted for p1', target: 'p1' }, 'p1');
    const dup = r1.putNotice('owner1', 'consent:p1:1', { code: 'listen.consent.granted', text: 'Duplicate', target: 'p1' }, 'p1');
    expect(seq1).toBeGreaterThan(1);
    expect(dup).toBeUndefined();
    r1.close();

    // Reopen after restart: both legacy wait row and wait-free row persist.
    const r2 = new WaitRegistry({ path: file, now: () => 3000 });
    const feed = r2.notices('owner1');
    expect(feed).toHaveLength(2);
    expect(feed[0]).toMatchObject({ wait: 'wt_old', source: 'wait', event: 'finished' });
    expect(feed[1]).toMatchObject({
      wait: null,
      source: 'notice',
      event: 'notice',
      final: false,
      block: { event: 'notice', code: 'listen.consent.granted', text: 'Consent granted for p1', target: 'p1' },
    });
    expect(waitNoticeLine(feed[1]!)).toBe('[listen.consent.granted] Consent granted for p1');
    expect(r2.ack('owner1', { upTo: feed[1]!.seq })).toBe(2);
    expect(r2.unread('owner1')).toBe(0);
    r2.close();
  });

  it('delivers child finished, failed, and needs_you events to session waiters without duplicates #RF-16', () => {
    const file = tempDb();
    const log = new SqliteSessionLog(file);
    const hub = new Hub(log);
    const delivered: { waiter: string; event: string; status?: string; reqId?: string }[] = [];
    const wd = new WaitDispatcher({
      registry: new WaitRegistry({ db: log.db }),
      log,
      onEvent: (fn) => hub.onEvent(fn),
      onSessionWait: (w, d) => {
        if ('session' in w.waiter) {
          delivered.push({
            waiter: w.waiter.session,
            event: d.event,
            ...(d.block.status ? { status: d.block.status } : {}),
            ...(d.block.request?.requestId ? { reqId: d.block.request.requestId } : {}),
          });
        }
      },
    });
    wd.start();
    const reg = wd.register({
      id: 'wt_sess_1',
      child: { sessionKey: 'child:1' },
      waiter: { session: 'parent:1' },
      events: ['needs_you', 'turn', 'finished'],
      until: 'end',
      answerBy: 'person',
      madeBy: 'cli',
    });
    expect(reg.ok).toBe(true);

    // Child asks a human question -> needs_you.
    hub.append('child:1', {
      ts: 100,
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      visibility: 'participants',
      turnId: 't1',
      body: {
        t: 'request.opened',
        requestId: 'req_1',
        kind: 'question',
        title: 'Proceed?',
        risk: {},
        allowedDecisions: ['allow_once'],
        allowAlways: false,
        defaultDeny: true,
        resolver: { kind: 'human', principals: ['owner'], routes: [] },
      },
    });
    wd.pumpChild('child:1');
    // Second pump must not duplicate.
    wd.pumpChild('child:1');

    // Child fails a turn -> turn (status: failed).
    hub.append('child:1', {
      ts: 200,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      turnId: 't1',
      body: { t: 'turn.completed', turnId: 't1', status: 'failed', error: { code: 'boom', message: 'failed' } },
    });
    wd.pumpChild('child:1');

    // Child ends -> finished.
    hub.append('child:1', {
      ts: 300,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: { t: 'notice', code: 'session_ended', message: 'done' },
    });
    wd.pumpChild('child:1');

    expect(delivered).toEqual([
      { waiter: 'parent:1', event: 'needs_you', reqId: 'req_1' },
      { waiter: 'parent:1', event: 'turn', status: 'failed' },
      { waiter: 'parent:1', event: 'finished', status: 'ended' },
    ]);
    wd.stop();
    log.close();
  });
});

describe('ListenManager core guarantees (RF-16, RF-17)', () => {
  it('batches items and guarantees at most one active push delivery at a time per session #RF-16', async () => {
    let active = 0;
    let maxConcurrent = 0;
    const batches: ListenItem[][] = [];
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let unblockFirst!: () => void;
    const gateFirst = new Promise<void>((r) => {
      unblockFirst = r;
    });

    const mgr = new ListenManager({
      onDeliver: async (_listener, items) => {
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        batches.push(items);
        if (batches.length === 1) {
          releaseFirst();
          await gateFirst;
        }
        active--;
        return 'delivered';
      },
    });
    mgr.start();
    mgr.addListener({ target: 's:target', channel: { via: 'input' }, madeBy: 'cli' });

    // First item starts delivery and blocks inside onDeliver.
    mgr.enqueue({ target: 's:target', kind: 'tell', expect: 'none', from: 's:a', summary: 'first' });
    await firstStarted;

    // Three more items arrive while the first delivery is still active.
    mgr.enqueue({ target: 's:target', kind: 'tell', expect: 'none', from: 's:a', summary: 'second' });
    mgr.enqueue({ target: 's:target', kind: 'tell', expect: 'none', from: 's:a', summary: 'third' });
    mgr.enqueue({ target: 's:target', kind: 'tell', expect: 'none', from: 's:b', summary: 'fourth' });

    // Still only 1 active delivery.
    expect(maxConcurrent).toBe(1);
    expect(batches).toHaveLength(1);

    // Release first delivery -> remaining 3 items drain in ONE batched delivery.
    unblockFirst();
    await mgr.idle();

    expect(maxConcurrent).toBe(1);
    expect(batches).toHaveLength(2);
    expect(batches[0]!.map((i) => i.summary)).toEqual(['first']);
    expect(batches[1]!.map((i) => i.summary)).toEqual(['second', 'third', 'fourth']);
    expect(mgr.pendingCount('s:target')).toBe(0);
    mgr.close();
  });

  it('caps pending queue by dropping oldest notice, never a request, and leaves items pending on long-poll disconnect #RF-16', async () => {
    const mgr = new ListenManager({ limits: { pendingCap: 3, perMinute: 50, perHour: 100, pairCount: 50 } });
    // Fill with 1 request + 2 notices.
    expect(mgr.enqueue({ target: 's:t', kind: 'ask', expect: 'reply', from: 's:a', summary: 'req-1', requestId: 'ask_1' }).ok).toBe(true);
    expect(mgr.enqueue({ target: 's:t', kind: 'tell', expect: 'none', from: 's:a', summary: 'note-1' }).ok).toBe(true);
    expect(mgr.enqueue({ target: 's:t', kind: 'tell', expect: 'none', from: 's:a', summary: 'note-2' }).ok).toBe(true);
    // 4th item drops oldest notice (note-1), keeping req-1!
    expect(mgr.enqueue({ target: 's:t', kind: 'tell', expect: 'none', from: 's:a', summary: 'note-3' }).ok).toBe(true);

    const claimed = mgr.claimBatch('s:t', 10);
    expect(claimed.items.map((i) => i.summary)).toEqual(['req-1', 'note-2', 'note-3']);

    // If all 3 slots hold requests, 4th send refuses queue_full (never drops requests).
    expect(mgr.enqueue({ target: 's:t', kind: 'ask', expect: 'reply', from: 's:a', summary: 'r1', requestId: 'r1' }).ok).toBe(true);
    expect(mgr.enqueue({ target: 's:t', kind: 'ask', expect: 'reply', from: 's:a', summary: 'r2', requestId: 'r2' }).ok).toBe(true);
    expect(mgr.enqueue({ target: 's:t', kind: 'ask', expect: 'reply', from: 's:a', summary: 'r3', requestId: 'r3' }).ok).toBe(true);
    const over = mgr.enqueue({ target: 's:t', kind: 'tell', expect: 'none', from: 's:a', summary: 'n4' });
    expect(over).toMatchObject({ ok: false, code: 'queue_full' });
    mgr.claimBatch('s:t', 10);

    // Long-poll disconnect leaves subsequently enqueued items pending.
    const ac = new AbortController();
    const waitP = mgr.next('s:t', { waitMs: 5000 }, ac.signal);
    ac.abort();
    const abortedRes = await waitP;
    expect(abortedRes.items).toEqual([]);
    mgr.enqueue({ target: 's:t', kind: 'tell', expect: 'none', from: 's:a', summary: 'after-disconnect' });
    expect(mgr.pendingCount('s:t')).toBe(1);
    const nextRes = await mgr.next('s:t', { once: true });
    expect(nextRes.items.map((i) => i.summary)).toEqual(['after-disconnect']);
    mgr.close();
  });

  it('enforces self-suppression, hop limit, pair loop guard, sender rate caps, and clientId dedup #RF-16', () => {
    let t = 10_000;
    const mgr = new ListenManager({ now: () => t, limits: { maxHops: 2, pairCount: 3, perMinute: 4, perHour: 10 } });

    expect(mgr.enqueue({ target: 's:a', kind: 'tell', expect: 'none', from: 's:a', summary: 'self' })).toMatchObject({ ok: false, code: 'self' });
    expect(mgr.enqueue({ target: 's:b', kind: 'tell', expect: 'none', from: 's:a', summary: 'too deep', hop: 3 })).toMatchObject({ ok: false, code: 'loop_guard' });

    const r1 = mgr.enqueue({ target: 's:b', kind: 'tell', expect: 'none', from: 's:a', summary: 'm1', clientId: 'cid-1' });
    const dup = mgr.enqueue({ target: 's:b', kind: 'tell', expect: 'none', from: 's:a', summary: 'm1', clientId: 'cid-1' });
    expect(r1.ok && dup.ok && dup.duplicate && r1.item.id === dup.item.id).toBe(true);

    expect(mgr.enqueue({ target: 's:b', kind: 'tell', expect: 'none', from: 's:a', summary: 'm2' }).ok).toBe(true);
    expect(mgr.enqueue({ target: 's:b', kind: 'tell', expect: 'none', from: 's:a', summary: 'm3' }).ok).toBe(true);
    // 4th message on same pair hits pairCount=3 -> loop_guard.
    expect(mgr.enqueue({ target: 's:b', kind: 'tell', expect: 'none', from: 's:a', summary: 'm4' })).toMatchObject({ ok: false, code: 'loop_guard' });

    // Different target uses 4th perMinute slot, then 5th hits rate_limited.
    expect(mgr.enqueue({ target: 's:c', kind: 'tell', expect: 'none', from: 's:a', summary: 'c1' }).ok).toBe(true);
    expect(mgr.enqueue({ target: 's:d', kind: 'tell', expect: 'none', from: 's:a', summary: 'd1' })).toMatchObject({ ok: false, code: 'rate_limited' });

    // Advance past 1 minute -> sender can message s:d again.
    t += 61_000;
    expect(mgr.enqueue({ target: 's:d', kind: 'tell', expect: 'none', from: 's:a', summary: 'd2' }).ok).toBe(true);
    mgr.close();
  });

  it('persists durable timers in SQLite and recovers missed firings on restart without double-firing #RF-16', () => {
    const file = tempDb();
    let now = 100_000;
    const m1 = new ListenManager({ path: file, now: () => now });
    const added = m1.addTimer({ target: 's:w', delayMs: 5000, note: 'check build', madeBy: 'cli' });
    expect(added.ok).toBe(true);
    m1.close();

    // Restart after fireAt has passed -> fires immediately on start().
    now = 110_000;
    const m2 = new ListenManager({ path: file, now: () => now });
    m2.start();
    const timers = m2.listTimers({ target: 's:w', includeEnded: true });
    expect(timers).toHaveLength(1);
    expect(timers[0]!.state).toBe('fired');
    const items = m2.claimBatch('s:w', 10).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'timer', expect: 'none', summary: 'check build', timerId: timers[0]!.id });

    // Second fireDueTimers / restart never fires it twice.
    expect(m2.fireDueTimers()).toEqual([]);
    m2.close();
  });

  it('enforces echo-proved consent lifecycle, expiry, revocation, linePerHour, and safe line framing #RF-17', () => {
    let now = 50_000;
    const mgr = new ListenManager({ now: () => now });
    expect(mgr.isConsented('pane:1')).toBe(false);

    const ch = mgr.requestConsent('pane:1');
    expect(ch.state).toBe('pending');
    expect(ch.code).toMatch(/^aio-consent-[a-z0-9]{12}$/);

    // Not echoed on screen -> refused.
    expect(mgr.verifyConsent('pane:1', ch.code!, false)).toMatchObject({ ok: false, code: 'consent_not_echoed' });
    expect(mgr.isConsented('pane:1')).toBe(false);

    // Wrong code -> refused.
    expect(mgr.verifyConsent('pane:1', 'aio-consent-wrongcode123', true)).toMatchObject({ ok: false, code: 'consent_invalid' });

    // Expired after 60s -> refused.
    now += 61_000;
    expect(mgr.verifyConsent('pane:1', ch.code!, true)).toMatchObject({ ok: false, code: 'consent_expired' });

    // Fresh challenge + screenMatched: true -> granted with evidence: 'echo'.
    const ch2 = mgr.requestConsent('pane:1');
    const verified = mgr.verifyConsent('pane:1', ch2.code!, true);
    expect(verified).toMatchObject({ ok: true, consent: { state: 'granted', evidence: 'echo' } });
    expect(mgr.isConsented('pane:1')).toBe(true);

    // linePerHour: 4
    for (let i = 0; i < LISTEN_LIMITS.linePerHour; i++) expect(mgr.consumeLineQuota('pane:1')).toBe(true);
    expect(mgr.consumeLineQuota('pane:1')).toBe(false);

    // Revocation is immediate.
    mgr.revokeConsent('pane:1');
    expect(mgr.isConsented('pane:1')).toBe(false);

    // Framed line is <= 200 chars, single line, strips control chars / escapes, no leading !/#, never carries body.
    const line = formatListenLine([
      { kind: 'tell', expect: 'none', from: 's:sender', summary: '!rm -rf /\n\x1b[201~\x1b[31m"evil"\x1b[0m ' + 'x'.repeat(300) },
    ]);
    expect(line.length).toBeLessThanOrEqual(200);
    expect(line).not.toMatch(/[\r\n\x00-\x1f\x7f]/);
    expect(line.startsWith('[aio notice] ')).toBe(true);
    mgr.close();
  });

  it('prevents duplicate delivery between concurrent push and pull and routes multi-listener kinds without starvation #RF-16', async () => {
    const pushed: { listenerId: string; summaries: string[] }[] = [];
    let releasePush!: () => void;
    const pushStarted = new Promise<void>((r) => {
      releasePush = r;
    });
    let unblockPush!: () => void;
    const gate = new Promise<void>((r) => {
      unblockPush = r;
    });

    const mgr = new ListenManager({
      onDeliver: async (listener, items) => {
        pushed.push({ listenerId: listener.id, summaries: items.map((i) => i.summary) });
        if (listener.channel.via === 'input') {
          releasePush();
          await gate;
        }
        return 'delivered';
      },
    });
    mgr.start();

    // Higher-priority `input` listener ONLY wants `timer`; lower-priority `line` listener wants `tell`.
    const inputL = mgr.addListener({ target: 's:multi', channel: { via: 'input' }, kinds: ['timer'], madeBy: 'cli' });
    const lineL = mgr.addListener({ target: 's:multi', channel: { via: 'line' }, kinds: ['tell'], madeBy: 'cli' });
    expect(inputL.ok && lineL.ok).toBe(true);

    // Enqueue a `tell`: must NOT be starved by the higher-priority `input` listener for `timer`!
    mgr.enqueue({ target: 's:multi', kind: 'tell', expect: 'none', from: 's:a', summary: 'routed-to-line' });
    await mgr.idleTarget('s:multi');
    expect(pushed).toEqual([{ listenerId: (lineL as { ok: true; listener: { id: string } }).listener.id, summaries: ['routed-to-line'] }]);

    // Now start a slow push on `input` (timer) while a concurrent pull calls `next()` -> pull must NOT steal the in-flight item!
    mgr.enqueue({ target: 's:multi', kind: 'timer', expect: 'none', from: 'timer:1', summary: 'in-flight-timer', skipRateCheck: true });
    await pushStarted;
    const pulled = await mgr.next('s:multi', { once: true });
    expect(pulled.items).toEqual([]);
    unblockPush();
    await mgr.idleTarget('s:multi');
    expect(pushed).toHaveLength(2);
    expect(pushed[1]!.summaries).toEqual(['in-flight-timer']);
    expect(mgr.pendingCount('s:multi')).toBe(0);
    mgr.close();
  });

  it('commits markDelivered atomically inside Hub.batch on a shared SQLite DB, rolls back on throw, and post-call mark is a no-op #WN-3', async () => {
    const file = tempDb();
    const log = new SqliteSessionLog({ path: file });
    const hub = new Hub(log);
    let failFirst = true;
    const mgr = new ListenManager({
      db: log.db,
      onDeliver: (_listener, items, markDelivered) => {
        try {
          hub.batch(() => {
            hub.append('s:atomic', {
              ts: Date.now(),
              level: 'primary',
              audience: 'status',
              durability: 'durable',
              body: { t: 'input.admitted', inputId: `wake:${items[0]!.id}`, disposition: 'queued' },
            });
            expect(markDelivered(items.map((i) => i.id))).toBe(1);
            if (failFirst) {
              failFirst = false;
              throw new Error('simulated batch abort');
            }
          });
          return 'delivered';
        } catch {
          return 'deferred';
        }
      },
    });
    mgr.start();
    mgr.addListener({ target: 's:atomic', channel: { via: 'input' }, kinds: ['tell'], madeBy: 'local:me' });
    const enq = mgr.enqueue({ target: 's:atomic', kind: 'tell', expect: 'none', from: 's:ci', summary: 'atomic wake' });
    expect(enq.ok).toBe(true);
    await mgr.idleTarget('s:atomic');

    // First attempt rolled back BOTH input.admitted AND listen_items.state!
    expect(log.read('s:atomic', 0)).toEqual([]);
    const afterRollback = log.db.prepare('SELECT state FROM listen_items WHERE id = ?').get(enq.ok ? enq.item.id : '') as { state: string };
    expect(afterRollback.state).toBe('pending');

    // Second attempt commits BOTH atomically; subsequent markDelivered is a no-op (`WHERE state = 'pending'`).
    mgr.retryDeferred();
    await mgr.idleTarget('s:atomic');
    expect(log.read('s:atomic', 0).map((e) => e.body.t)).toEqual(['input.admitted']);
    const afterCommit = log.db.prepare('SELECT state, delivered_at FROM listen_items WHERE id = ?').get(enq.ok ? enq.item.id : '') as { state: string; delivered_at: number };
    expect(afterCommit.state).toBe('delivered');
    expect(mgr.markDelivered([enq.ok ? enq.item.id : ''])).toBe(0);

    mgr.stop();
    log.close();
  });

  it('triggerDelivery and retryDeferred do nothing before start() so startup events cannot fire wakes prematurely #WN-3', async () => {
    const delivered: string[] = [];
    const mgr = new ListenManager({
      onDeliver: (_listener, items) => {
        delivered.push(...items.map((i) => i.summary));
        return 'delivered';
      },
    });
    mgr.addListener({ target: 's:boot', channel: { via: 'input' }, kinds: ['tell'], madeBy: 'local:me' });
    // Enqueue and trigger before start() (e.g. Step 2 waits.start() or Step 6 settleLeftover()).
    mgr.enqueue({ target: 's:boot', kind: 'tell', expect: 'none', from: 's:ci', summary: 'early wake' });
    mgr.triggerDelivery('s:boot');
    mgr.retryDeferred();
    await new Promise((r) => setTimeout(r, 20));
    expect(delivered).toEqual([]);
    expect(mgr.pendingCount('s:boot')).toBe(1);

    // Once start() runs (Step 10), pending wakes deliver cleanly.
    mgr.start();
    await mgr.idleTarget('s:boot');
    expect(delivered).toEqual(['early wake']);
    expect(mgr.pendingCount('s:boot')).toBe(0);
    mgr.close();
  });
});
