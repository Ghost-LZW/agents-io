import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { formatListenLine, listenSummaryLines, LISTEN_LIMITS, type ListenItem } from '@agents-io/protocol';
import { ListenManager, SelfWakeLimitError, SqliteSessionLog, WaitDispatcher, WaitRegistry, Hub, waitNoticeLine } from '../src/index.js';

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
  it('uses the UTF-16 inline budget on enqueue, retry, pane read and restart without clipping the original #RF-16 #RF-17 #RF-24', () => {
    const path = tempDb();
    const first = new ListenManager({ path });
    const tell = { kind: 'tell', expect: 'none', target: 's:reader', from: 's:author', agentTell: true, summary: 'Report' } as const;
    const inline = '字'.repeat(LISTEN_LIMITS.bodyMaxChars - 2) + '📄';
    const body = 'x'.repeat(LISTEN_LIMITS.bodyMaxChars - 1) + '📄';
    const small = first.enqueue({ ...tell, body: inline });
    const long = first.enqueue({ ...tell, body, clientId: 'report' });
    if (!small.ok || !long.ok) throw new Error('could not enqueue reports');
    expect(small.item.body).toBe(inline);
    expect(small.item).not.toHaveProperty('bodyRef');
    const { id } = long.item;
    const bodyRef = 'li:' + id;
    expect(long.item.bodyRef).toBe(bodyRef);
    expect(long.item).not.toHaveProperty('body');
    expect(first.enqueue({ ...tell, body: 'retry', clientId: 'report' })).toEqual({ ...long, duplicate: true });
    expect(first.findByClientId(tell.target, tell.from, 'report')).toEqual(long.item);
    expect(first.summary({ target: tell.target }).count).toBe(2);
    first.markDelivered([id], 123, false, 'listen');
    first.markTyped([id]);
    first.close();

    const next = new ListenManager({ path });
    expect(next.db.prepare('SELECT body FROM listen_items WHERE id = ?').get(id)?.body).toBe(body);
    expect(next.readItem('s:other', id)).toBeUndefined();
    const [item] = next.claimBatch(tell.target, 1).items;
    expect(item).toMatchObject({ id, bodyRef, deliveredAt: 123 });
    expect(item).not.toHaveProperty('body');
    expect(next.readItem(tell.target, id)).toEqual(item);
    expect(next.claimBatch(tell.target).items).toMatchObject([{ id: small.item.id, body: inline }]);
    expect(next.pendingCount(tell.target)).toBe(0);
    next.close();
  });

  it('keeps a lower reach budget independent of system items and rule prompts #RF-16 #IR-3', () => {
    const mgr = new ListenManager({ limits: { bodyMaxChars: 5 } });
    const input = { target: 's:reader', expect: 'none', from: 's:writer', summary: 'Report', body: 'report details' } as const;
    const ask = mgr.enqueue({ ...input, kind: 'ask', expect: 'reply', requestId: 'ask_1' });
    if (!ask.ok) throw new Error(ask.message);
    expect(ask.item.bodyRef).toBe('li:' + ask.item.id);
    expect(ask.item).not.toHaveProperty('body');
    expect(mgr.db.prepare('SELECT body FROM listen_items WHERE id = ?').get(ask.item.id)?.body).toBe(input.body);
    expect(mgr.enqueue({ ...input, kind: 'session' })).toMatchObject({ item: { body: 'repor' } });
    expect(mgr.enqueue({ ...input, kind: 'tell', from: 'role:review', skipRateCheck: true })).toMatchObject({ item: { body: 'repor' } });
    const prompt = 'x'.repeat(LISTEN_LIMITS.ruleBodyMaxChars);
    const rule = mgr.enqueueRuleItem({
      ...input, body: prompt + 'oversize', clientId: 'rule-1', from: 'rule:delegate',
      meta: { ruleId: 'delegate', stepIndex: 0, inputId: 'in_1', standing: 'observe' },
    });
    expect(rule).toMatchObject({ item: { body: prompt } });
    expect(mgr.claimBatch(input.target, 1, ['request']).items).toMatchObject([{ body: prompt }]);
    mgr.close();
  });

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

  it('a refusal by a rate says when to retry; senderRates shows each cap, what is used and when its window resets #RF-16', () => {
    let t = 1_000_000;
    const mgr = new ListenManager({ now: () => t, limits: { pairCount: 2, perMinute: 3, perHour: 10 } });
    expect(mgr.senderRates('s:a')).toEqual({
      perMinute: { max: 3, windowMs: 60_000, used: 0 },
      perHour: { max: 10, windowMs: 3_600_000, used: 0 },
      perPair: { max: 2, windowMs: LISTEN_LIMITS.pairWindowMs, pairs: [] },
    });

    expect(mgr.enqueue({ target: 's:b', kind: 'tell', expect: 'none', from: 's:a', summary: 'b1' }).ok).toBe(true);
    t += 5_000;
    expect(mgr.enqueue({ target: 's:b', kind: 'tell', expect: 'none', from: 's:a', summary: 'b2' }).ok).toBe(true);
    // The per-pair cap: refused, and told when the pair's window (opened at the first send) ends.
    const pair = mgr.enqueue({ target: 's:b', kind: 'tell', expect: 'none', from: 's:a', summary: 'b3' });
    const pairEnd = 1_000_000 + LISTEN_LIMITS.pairWindowMs;
    expect(pair).toMatchObject({ ok: false, code: 'loop_guard', retryAt: pairEnd });
    expect(!pair.ok && pair.message).toContain(`retry in ${(pairEnd - t) / 1000} s (${new Date(pairEnd).toISOString()})`);

    expect(mgr.enqueue({ target: 's:c', kind: 'tell', expect: 'none', from: 's:a', summary: 'c1' }).ok).toBe(true);
    // The per-minute cap (3 used): refused, retry when the minute that began at the first send ends.
    const minute = mgr.enqueue({ target: 's:d', kind: 'tell', expect: 'none', from: 's:a', summary: 'd1' });
    expect(minute).toMatchObject({ ok: false, code: 'rate_limited', retryAt: 1_060_000 });
    expect(!minute.ok && minute.message).toMatch(/per minute; retry in 55 s \(/);

    expect(mgr.senderRates('s:a')).toEqual({
      perMinute: { max: 3, windowMs: 60_000, used: 3, resetsAt: 1_060_000 },
      perHour: { max: 10, windowMs: 3_600_000, used: 3, resetsAt: 1_000_000 + 3_600_000 },
      perPair: {
        max: 2,
        windowMs: LISTEN_LIMITS.pairWindowMs,
        pairs: [
          { target: 's:b', used: 2, resetsAt: pairEnd },
          { target: 's:c', used: 1, resetsAt: 1_005_000 + LISTEN_LIMITS.pairWindowMs },
        ],
      },
    });
    // Another sender's counters are its own.
    expect(mgr.senderRates('s:b').perMinute.used).toBe(0);
    // A window that ended counts as unused.
    t += 60_000;
    expect(mgr.senderRates('s:a').perMinute).toEqual({ max: 3, windowMs: 60_000, used: 0 });
    mgr.close();
  });

  it('a refusal by several exhausted rates names each and gives the time the last of them ends; a retry then is taken #RF-16', () => {
    let t = 1_000_000;
    const mgr = new ListenManager({ now: () => t, limits: { perMinute: 3, perHour: 3 } });
    for (const s of ['b', 'c', 'd']) {
      expect(mgr.enqueue({ target: `s:${s}`, kind: 'tell', expect: 'none', from: 's:a', summary: s }).ok).toBe(true);
    }
    const refused = mgr.enqueue({ target: 's:e', kind: 'tell', expect: 'none', from: 's:a', summary: 'e1' });
    const hourEnd = 1_000_000 + 3_600_000;
    expect(refused).toMatchObject({ ok: false, code: 'rate_limited', retryAt: hourEnd });
    expect(!refused.ok && refused.message).toMatch(/per minute; .* per hour; retry in 3600 s \(/);
    t = hourEnd;
    expect(mgr.enqueue({ target: 's:e', kind: 'tell', expect: 'none', from: 's:a', summary: 'e2' }).ok).toBe(true);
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
      { id: 'li_1', kind: 'tell', expect: 'none', from: 's:sender', summary: '!rm -rf /\n\x1b[201~\x1b[31m"evil"\x1b[0m ' + 'x'.repeat(300) },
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

  it('migrates legacy listen_timers additively (TS-7), protects pending timers from pendingCap eviction, and supports pause/resume/cancel #RF-16 #WN-3', () => {
    const file = tempDb();
    // Seed a legacy DB without paused_at / pause_reason / delivered_at / delivery_error or listen_wake_streaks.
    const raw = new DatabaseSync(file);
    raw.exec(`
      CREATE TABLE listen_timers (
        id TEXT PRIMARY KEY, target TEXT NOT NULL, fire_at INTEGER NOT NULL, note TEXT NOT NULL,
        state TEXT NOT NULL, created_at INTEGER NOT NULL, fired_at INTEGER, cancelled_at INTEGER, made_by TEXT NOT NULL
      );
      INSERT INTO listen_timers VALUES ('lt_legacy', 's:a', 200000, 'legacy timer', 'armed', 100000, NULL, NULL, 'local:owner');
    `);
    raw.close();

    let now = 150_000;
    const mgr = new ListenManager({ path: file, now: () => now, limits: { pendingCap: 3, maxTimersPerTarget: 2, minTimerDelayMs: 60_000 } });
    // Legacy timer survived additive migration and is armed.
    expect(mgr.getTimer('lt_legacy')).toMatchObject({ id: 'lt_legacy', state: 'armed', note: 'legacy timer' });

    // Agent minTimerDelayMs enforced; owner bypasses; clientId dedup runs BEFORE quota and minDelay.
    expect(mgr.addTimer({ target: 's:a', delayMs: 30_000, note: 'too fast', madeBy: 'session:s:a' })).toMatchObject({
      ok: false,
      code: 'bad_request',
      detail: { minDelayMs: 60_000 },
    });
    const t2 = mgr.addTimer({ target: 's:a', delayMs: 60_000, note: 'agent ok', madeBy: 'session:s:a', clientId: 'cid-a' });
    expect(t2.ok).toBe(true);
    // Pause counts toward maxTimersPerTarget=2 (armed + paused = 2).
    const paused = mgr.pauseTimer(t2.ok ? t2.timer.id : '', 'owner');
    expect(paused).toMatchObject({ state: 'paused', pauseReason: 'owner', pausedAt: now });
    expect(mgr.listTimers({ target: 's:a' }).map((t) => t.state).sort()).toEqual(['armed', 'paused']);
    expect(mgr.countActiveTimers('s:a')).toBe(2);
    expect(mgr.addTimer({ target: 's:a', delayMs: 60_000, note: 'over cap', madeBy: 'session:s:a' })).toMatchObject({ ok: false, code: 'limit' });
    // Dedup on clientId succeeds even at cap!
    expect(mgr.addTimer({ target: 's:a', delayMs: 60_000, note: 'agent ok', madeBy: 'session:s:a', clientId: 'cid-a' })).toMatchObject({
      ok: true,
      timer: { id: t2.ok ? t2.timer.id : '' },
    });
    // Cancel accepts paused timers and frees quota.
    expect(mgr.cancelTimer(t2.ok ? t2.timer.id : '')).toMatchObject({ state: 'cancelled' });
    expect(mgr.countActiveTimers('s:a')).toBe(1);

    // Resume of past-due timer triggers fireDueTimers immediately.
    mgr.pauseTimer('lt_legacy', 'owner');
    now = 250_000;
    const resumed = mgr.resumeTimer('lt_legacy', { resetStreak: true });
    expect(resumed?.state).toBe('fired');

    // Flood pending notices past pendingCap=3: pending timer item MUST NEVER be evicted!
    for (let i = 0; i < 6; i++) {
      mgr.enqueue({ target: 's:a', kind: 'tell', expect: 'none', from: `s:other${i}`, summary: `notice ${i}`, skipRateCheck: true });
    }
    const items = mgr.claimBatch('s:a', 20).items;
    expect(items.some((i) => i.kind === 'timer' && i.timerId === 'lt_legacy')).toBe(true);
    mgr.close();
  });

  it('routes hosted timers via dedicated onDeliverTimer (excluding from generic input batching), leaves observed timers for listeners/pull, and enforces maxConsecutiveSelfWakes in Phase 1 & Phase 2 #WN-3 #RF-16 #RF-17', async () => {
    const file = tempDb();
    const log = new SqliteSessionLog({ path: file });
    const hub = new Hub(log);
    let now = 100_000;
    const directDelivered: string[] = [];
    const listenerDelivered: string[] = [];
    const limitTrips: { target: string; count: number; pausedCount: number; trippedAt: number }[] = [];

    const mgr = new ListenManager({
      db: log.db,
      now: () => now,
      limits: { minTimerDelayMs: 0, maxConsecutiveSelfWakes: 2 },
      mayDeliverDirect: (target) => target === 's:hosted',
      onDeliver: (_listener, items) => {
        listenerDelivered.push(...items.map((i) => `${i.target}:${i.kind}:${i.summary}`));
        return 'delivered';
      },
      onDeliverTimer: (item, timer, markDelivered) => {
        try {
          hub.batch(() => {
            hub.append(timer.target, {
              ts: now,
              level: 'primary',
              audience: 'status',
              durability: 'durable',
              body: { t: 'input.admitted', inputId: `wake:timer:${timer.id}`, disposition: 'queued' },
            });
            markDelivered();
          });
          directDelivered.push(`${timer.id}:${timer.note}`);
          return 'delivered';
        } catch (err) {
          if (err instanceof SelfWakeLimitError) return { paused: 'self_wake_limit' };
          throw err;
        }
      },
      onSelfWakeLimit: (target, count, pausedCount, trippedAt) => {
        limitTrips.push({ target, count, pausedCount, trippedAt });
      },
    });
    mgr.start();

    // Even with an active `via: "input"` listener on `s:hosted`, timers MUST flow exclusively through `onDeliverTimer`!
    mgr.addListener({ target: 's:hosted', channel: { via: 'input' }, kinds: ['tell', 'timer'], madeBy: 'local:owner' });
    // Pre-arm 3 simultaneous self-set timers for the exact same fireAt (exceeds cap of 2!).
    const t1 = mgr.addTimer({ target: 's:hosted', delayMs: 1000, note: 'w1', madeBy: 'session:s:hosted' });
    const t2 = mgr.addTimer({ target: 's:hosted', delayMs: 1000, note: 'w2', madeBy: 'session:s:hosted' });
    const t3 = mgr.addTimer({ target: 's:hosted', delayMs: 1000, note: 'w3', madeBy: 'session:s:hosted' });
    expect(t1.ok && t2.ok && t3.ok).toBe(true);

    // Also arm a timer on an observed target (`mayDeliverDirect` refuses): must NOT use `onDeliverTimer`, stays pullable!
    const obsT = mgr.addTimer({ target: 's:observed', delayMs: 1000, note: 'obs note', madeBy: 'local:owner' });
    expect(obsT.ok).toBe(true);

    now += 2000;
    mgr.fireDueTimers();
    await mgr.idle();

    // Exactly 2 self-wakes delivered via `onDeliverTimer`, 0 via `onDeliver`; 3rd auto-paused by Phase 2!
    expect(directDelivered).toHaveLength(2);
    expect(listenerDelivered).toEqual([]);
    expect(mgr.getStreak('s:hosted')).toMatchObject({ count: 2, pausedByLimit: true });
    expect(mgr.getTimer(t3.ok ? t3.timer.id : '')).toMatchObject({ state: 'paused', pauseReason: 'self_wake_limit' });
    expect(limitTrips).toHaveLength(1);
    expect(limitTrips[0]).toMatchObject({ target: 's:hosted', count: 2, pausedCount: 1 });

    // Arming another self-set timer while at cap is refused with `self_wake_limit`.
    expect(mgr.addTimer({ target: 's:hosted', delayMs: 1000, note: 'blocked', madeBy: 'session:s:hosted' })).toMatchObject({
      ok: false,
      code: 'self_wake_limit',
    });

    // Observed target timer stayed pending in `listen_items` for pull!
    const obsPulled = await mgr.next('s:observed', { once: true });
    expect(obsPulled.items).toHaveLength(1);
    expect(obsPulled.items[0]).toMatchObject({ kind: 'timer', summary: 'obs note' });

    // Owner resume with `resetStreak: true` resets streak and immediately delivers the past-due paused timer t3!
    mgr.resumeTimer(t3.ok ? t3.timer.id : '', { resetStreak: true });
    await mgr.idle();
    expect(directDelivered).toHaveLength(3);
    expect(mgr.getStreak('s:hosted')).toMatchObject({ count: 1, pausedByLimit: false });

    mgr.stop();
    log.close();
  });

  it('Crash Point C & atomic SelfWakeLimitError rollback on onDeliverTimer, exact pausedCount across simultaneous excess timers, and observed-pane listener streak cap #WN-3 #RF-16 #RF-17', async () => {
    const file = tempDb();
    const log = new SqliteSessionLog({ path: file });
    const hub = new Hub(log);
    let now = 200_000;

    // 1. Crash Point C: abort inside Hub.batch during `onDeliverTimer` rolls back input.admitted, listen_items, listen_timers.delivered_at, and streak!
    let failOnce = true;
    const trips: { target: string; count: number; pausedCount: number }[] = [];
    const mgr = new ListenManager({
      db: log.db,
      now: () => now,
      limits: { minTimerDelayMs: 0, maxConsecutiveSelfWakes: 2 },
      mayDeliverDirect: (target) => target === 's:crashc' || target === 's:race',
      onDeliver: (_listener, items, markDelivered) => {
        hub.batch(() => {
          hub.append(items[0]!.target, {
            ts: now,
            level: 'primary',
            audience: 'status',
            durability: 'durable',
            body: { t: 'input.admitted', inputId: `wake:obs:${items[0]!.id}`, disposition: 'queued' },
          });
          markDelivered();
        });
        return 'delivered';
      },
      onDeliverTimer: (_item, timer, markDelivered) => {
        try {
          // For `s:race`, simulate streak concurrently hitting cap AFTER Phase 2 pre-check and BEFORE `decided` runs!
          if (timer.target === 's:race') {
            mgr.incrementSelfWakeStreakInTx('s:race', now);
            mgr.incrementSelfWakeStreakInTx('s:race', now);
          }
          hub.batch(() => {
            hub.append(timer.target, {
              ts: now,
              level: 'primary',
              audience: 'status',
              durability: 'durable',
              body: { t: 'input.admitted', inputId: `wake:timer:${timer.id}`, disposition: 'queued' },
            });
            markDelivered();
            if (timer.target === 's:crashc' && failOnce) {
              failOnce = false;
              throw new Error('simulated Crash Point C before COMMIT');
            }
          });
          return 'delivered';
        } catch (err) {
          if (err instanceof SelfWakeLimitError) return { paused: 'self_wake_limit' };
          return 'deferred';
        }
      },
      onSelfWakeLimit: (target, count, pausedCount) => {
        trips.push({ target, count, pausedCount });
      },
    });
    mgr.start();

    const tc = mgr.addTimer({ target: 's:crashc', delayMs: 1000, note: 'crash c', madeBy: 'session:s:crashc' });
    expect(tc.ok).toBe(true);
    const tcId = tc.ok ? tc.timer.id : '';
    now += 2000;
    mgr.fireDueTimers();
    await mgr.idleTarget('s:crashc');

    // First attempt rolled back ALL 4 writes!
    expect(log.read('s:crashc', 0)).toEqual([]);
    expect(mgr.pendingCount('s:crashc')).toBe(1);
    expect(mgr.getTimer(tcId)?.deliveredAt).toBeUndefined();
    expect(mgr.getStreak('s:crashc').count).toBe(0);

    // Retry commits ALL 4 writes atomically once!
    mgr.retryDeferred();
    await mgr.idleTarget('s:crashc');
    expect(log.read('s:crashc', 0).map((e) => e.body.t)).toEqual(['input.admitted']);
    expect(mgr.pendingCount('s:crashc')).toBe(0);
    expect(mgr.getTimer(tcId)?.deliveredAt).toBe(now);
    expect(mgr.getStreak('s:crashc').count).toBe(1);

    // 2. SelfWakeLimitError thrown INSIDE Hub.batch / decided rolls back `input.admitted` and pauses all excess timers accurately!
    const tr1 = mgr.addTimer({ target: 's:race', delayMs: 1000, note: 'r1', madeBy: 'session:s:race' });
    const tr2 = mgr.addTimer({ target: 's:race', delayMs: 1000, note: 'r2', madeBy: 'session:s:race' });
    expect(tr1.ok && tr2.ok).toBe(true);
    now += 2000;
    mgr.fireDueTimers();
    await mgr.idleTarget('s:race');
    // `input.admitted` was rolled back cleanly; BOTH pending fired timers were paused in one transaction (`pausedCount === 2`)!
    expect(log.read('s:race', 0)).toEqual([]);
    expect(mgr.getTimer(tr1.ok ? tr1.timer.id : '')).toMatchObject({ state: 'paused', pauseReason: 'self_wake_limit' });
    expect(mgr.getTimer(tr2.ok ? tr2.timer.id : '')).toMatchObject({ state: 'paused', pauseReason: 'self_wake_limit' });
    expect(trips.find((x) => x.target === 's:race')).toEqual({ target: 's:race', count: 2, pausedCount: 2 });

    // 3. Observed target (`mayDeliverDirect` refuses) with echo-consented `line` listener also enforces maxConsecutiveSelfWakes across simultaneous batch!
    mgr.addListener({ target: 's:obs-cap', channel: { via: 'line' }, kinds: ['timer'], madeBy: 'local:owner' });
    for (let i = 0; i < 4; i++) {
      expect(mgr.addTimer({ target: 's:obs-cap', delayMs: 1000, note: `obs-${i}`, madeBy: 'session:s:obs-cap' }).ok).toBe(true);
    }
    now += 2000;
    mgr.fireDueTimers();
    await mgr.idleTarget('s:obs-cap');
    // Only 2 delivered, 2 remaining paused in one transaction (`pausedCount === 2`), streak capped at 2!
    expect(log.read('s:obs-cap', 0)).toHaveLength(2);
    expect(mgr.getStreak('s:obs-cap')).toMatchObject({ count: 2, pausedByLimit: true });
    expect(trips.find((x) => x.target === 's:obs-cap')).toEqual({ target: 's:obs-cap', count: 2, pausedCount: 2 });

    mgr.stop();
    log.close();
  });
});

describe('Rule items to a terminal the host follows (decision 68)', () => {
  it('leaves answer-standing rule items of a followed terminal for listen.next, while a hosted session takes them as input #RF-17', async () => {
    const direct: string[] = [];
    const mgr = new ListenManager({
      mayDeliverDirect: (t) => !t.startsWith('observe:'),
      onDeliverRuleItem: async (item) => {
        direct.push(item.target);
        return 'deferred';
      },
    });
    mgr.start();
    const rule = (target: string, n: number) =>
      mgr.enqueueRuleItem({
        target,
        expect: 'reply',
        from: 'rule:r1',
        summary: `review ${n}`,
        requestId: `req_${n}`,
        clientId: `rule:r1:${n}`,
        meta: { ruleId: 'r1', stepIndex: 0, inputId: `in_${n}`, standing: 'answer' },
      });
    expect(rule('s:hosted', 1).ok).toBe(true);
    expect(rule('observe:m1/native-1', 2).ok).toBe(true);
    await mgr.idle();

    expect(direct).toEqual(['s:hosted']);
    expect(mgr.claimBatch('s:hosted').items).toHaveLength(0);
    const pulled = mgr.claimBatch('observe:m1/native-1').items;
    expect(pulled).toHaveLength(1);
    expect(pulled[0]).toMatchObject({ kind: 'request', summary: 'review 2', requestId: 'req_2' });
    mgr.close();
  });
});

describe('quiet tell history #RF-16 #RF-24', () => {
  const progress = (target: string, summary: string, topic = 'build') => ({
    target, from: 's:builder', kind: 'tell' as const, expect: 'none' as const, agentTell: true, skipRateCheck: true,
    summary, topic, body: 'details of ' + summary, clientId: summary,
  });

  it('migrates pending counts once without inventing historical delivery or topic metadata #RF-16 #RF-24', () => {
    const path = tempDb();
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE listen_items (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, target TEXT NOT NULL,
        kind TEXT NOT NULL, expect TEXT NOT NULL, from_id TEXT NOT NULL, summary TEXT NOT NULL,
        body TEXT, child TEXT, event TEXT, request_id TEXT, timer_id TEXT, client_id TEXT, hop INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, delivered_at INTEGER, state TEXT NOT NULL
      );
      INSERT INTO listen_items (id, target, kind, expect, from_id, summary, created_at, delivered_at, state) VALUES
        ('li_pending', 's:a', 'tell', 'none', 's:b', 'pending', 1, NULL, 'pending'),
        ('li_done', 's:a', 'tell', 'none', 's:b', 'done', 2, 3, 'delivered');
    `);
    legacy.close();
    const mgr = new ListenManager({ path });
    expect(mgr.pendingCounts()).toEqual({ 's:a': 1 });
    expect(mgr.delivery('li_done')).toEqual({ state: 'delivered', mode: null });
    expect(mgr.readItem('s:a', 'li_done')).not.toHaveProperty('topic');
    expect(mgr.readItem('s:a', 'li_done')).not.toHaveProperty('urgent');
    expect(mgr.enqueue(progress('s:a', 'new')).ok).toBe(true);
    mgr.close();
    const next = new ListenManager({ path });
    expect(next.pendingCounts()).toEqual({ 's:a': 2 });
    expect(next.claimBatch('s:a', 20, ['tell']).items.map((i) => i.summary)).toEqual(['pending', 'new']);
    expect(next.delivery('li_pending')).toEqual({ state: 'delivered', mode: 'pull' });
    expect(next.pendingCount('s:a')).toBe(0);
    next.close();
  });

  it('pages past a thousand notices to reach a late topic, child, push listener, timer and urgent wake, then moves every unread row #RF-24 #SI-12', async () => {
    let now = 100_000;
    const pushed: string[] = [];
    const wakes: string[] = [];
    const timers: string[] = [];
    const mgr = new ListenManager({
      now: () => now,
      mayWake: () => true,
      mayDeliverDirect: () => true,
      onWake: (_target, batch) => { wakes.push(...batch.map((i) => i.summary)); return 'delivered'; },
      onDeliver: (_listener, batch) => { pushed.push(...batch.map((i) => i.summary)); return 'delivered'; },
      onDeliverTimer: (i) => { timers.push(i.id); return 'delivered'; },
    });
    const target = 's:primary';
    const next = 's:next';
    mgr.start();
    const ids: string[] = [];
    for (let n = 0; n < 1_035; n++) {
      const item = mgr.enqueue(progress(target, 'step-' + n));
      if (!item.ok) throw new Error(item.message);
      ids.push(item.item.id);
    }
    mgr.retryDeferred();
    expect(wakes).toEqual([]);
    expect(mgr.pendingCount(target)).toBe(ids.length);
    let cursor: string | undefined;
    const seen: string[] = [];
    for (let page = 0; page < 11; page++) {
      const result = mgr.summary({ target, ...(cursor ? { cursor } : {}) });
      expect(result.count).toBe(page < 10 ? 100 : 35);
      expect(result.hasMore).toBe(page < 10);
      seen.push(...result.groups[0]!.ids);
      cursor = result.nextCursor;
    }
    expect(seen).toEqual(ids);
    const late = mgr.enqueue(progress(target, 'final check', 'other'));
    if (!late.ok) throw new Error(late.message);
    expect(mgr.summary({ target, cursor })).toMatchObject({ count: 1, groups: [{ ids: [late.item.id] }] });
    expect(mgr.summary({ target, topic: 'other' })).toMatchObject({ count: 1, groups: [{ ids: [late.item.id] }] });
    expect((await mgr.next(target, { topic: 'other', kinds: ['tell'] })).items).toMatchObject([{ id: late.item.id, body: 'details of final check' }]);
    mgr.addListener({ target, channel: { via: 'queue' }, madeBy: 'cli', kinds: ['session'] });
    mgr.enqueue({ target, from: 's:child', kind: 'session', expect: 'none', child: 's:child', summary: 'done' });
    expect(mgr.claimBatch(target, 1, ['session'], 's:child').items).toMatchObject([{ summary: 'done' }]);
    mgr.addListener({ target, channel: { via: 'input' }, madeBy: 'cli', kinds: ['ask'] });
    mgr.enqueue({ target, from: 's:caller', kind: 'ask', expect: 'reply', summary: 'accept?' });
    await mgr.idle();
    expect(pushed).toEqual(['accept?']);
    mgr.enqueue({ ...progress(target, 'halt'), urgent: true });
    await mgr.idle();
    expect(wakes).toEqual(['halt']);
    expect(mgr.addTimer({ target, delayMs: 1_000, madeBy: 'cli', note: 'next check' }).ok).toBe(true);
    now += 1_000;
    const [fired] = mgr.fireDueTimers();
    await mgr.idle();
    expect(timers).toEqual([fired!.id]);
    expect(mgr.delivery(fired!.id)).toEqual({ state: 'delivered', mode: 'wake' });
    expect(mgr.retarget(target, next)).toEqual({ items: ids.length, dropped: 0, listeners: 0 });
    expect(mgr.pendingCounts()).toEqual({ [next]: ids.length });
    const drained: string[] = [];
    for (let i = 0; i < Math.ceil(ids.length / 20); i++) {
      const batch = mgr.claimBatch(next, 20, ['tell']);
      drained.push(...batch.items.map((item) => item.id));
      expect(batch.remaining).toBe(ids.length - drained.length);
    }
    expect(drained).toEqual(ids);
    expect(mgr.pendingCounts()).toEqual({});
    expect(wakes).toEqual(['halt']);
    mgr.close();
  });

  it('keeps the 50 interactive slots independent in both directions, including rule and timer pressure #RF-16', () => {
    let now = 500_000;
    const mgr = new ListenManager({ now: () => now });
    const target = 's:full';
    const ask = { target, kind: 'ask', expect: 'reply', from: 's:caller', skipRateCheck: true } as const;
    const first = mgr.enqueue(progress(target, 'first'));
    if (!first.ok) throw new Error(first.message);
    for (let i = 0; i < 47; i++) expect(mgr.enqueue({ ...ask, summary: 'question ' + i }).ok).toBe(true);
    for (let i = 0; i < 3; i++) expect(mgr.enqueue({ ...progress(target, 'live-' + i), urgent: true }).ok).toBe(true);
    expect(mgr.enqueueRuleItem({
      target, expect: 'reply', from: 'rule:delegate', summary: 'decide', requestId: 'req_1', clientId: 'delegate-1',
      meta: { ruleId: 'delegate', stepIndex: 0, inputId: 'in_1', standing: 'answer' },
    }).ok).toBe(true);
    expect(mgr.addTimer({ target, delayMs: 1_000, madeBy: 'cli', note: 'check' }).ok).toBe(true);
    now += 1_000;
    expect(mgr.fireDueTimers()).toHaveLength(1);
    expect(mgr.enqueue({ ...ask, summary: 'last question' }).ok).toBe(true);
    expect(mgr.enqueue({ ...ask, summary: 'over cap' })).toMatchObject({ ok: false, code: 'queue_full' });
    expect(mgr.enqueue(progress(target, 'second'))).toMatchObject({ ok: true, pendingCount: 52 });
    expect(mgr.delivery(first.item.id)).toEqual({ state: 'pending', mode: 'quiet' });
    expect(mgr.claimBatch(target, 20, ['tell']).items.map((i) => i.summary)).toEqual(['first', 'second']);
    expect(mgr.pendingCount(target)).toBe(50);
    expect(mgr.db.prepare("SELECT summary FROM listen_items WHERE state = 'dropped' ORDER BY seq").all())
      .toEqual([{ summary: 'live-0' }, { summary: 'live-1' }, { summary: 'live-2' }]);
    mgr.close();
  });

  it('merges quiet replies with tells in both directions and claims them separately #RF-24', () => {
    const mgr = new ListenManager({ path: tempDb() });
    const target = 's:lead';
    const session = { target, from: 's:builder', kind: 'session', expect: 'none', event: 'turn', summary: 'done', body: 'private body' } as const;
    const add = (input: Parameters<ListenManager['enqueue']>[0]) => {
      const r = mgr.enqueue(input);
      if (!r.ok) throw new Error(r.message);
      return r.item.id;
    };
    const quiet = { ...session, replyMode: 'quiet' } as const;
    const a = add(progress(target, 'one'));
    const b = add({ ...quiet, requestId: 'q1', topic: 'build' });
    add({ ...session, requestId: 'ordinary' });
    add({ ...quiet });
    const c = add(progress(target, 'two', 'other'));
    const d = add({ ...quiet, requestId: 'q2' });
    const e = add({ ...quiet, requestId: 'q3', topic: 'build' });
    const f = add({ ...quiet, requestId: 'q1', topic: 'build' });
    const preview = mgr.summary({ target });
    expect(preview).toMatchObject({ count: 6, groups: [
      { ids: [a], topic: 'build' }, { ids: [b, f], requestId: 'q1', topic: 'build', from: session.from },
      { ids: [c] }, { ids: [d], requestId: 'q2', from: session.from }, { ids: [e], requestId: 'q3' },
    ] });
    expect(JSON.stringify(preview)).not.toContain('private body');
    expect(listenSummaryLines(preview).join('\n')).toContain('[quiet reply requestId=q2]');
    const newest = mgr.summary({ target, latest: true });
    expect(newest.subjects?.[2]).toMatchObject({ id: d, requestId: 'q2' });
    expect(listenSummaryLines(newest)[2]).toContain('[quiet reply requestId=q2]');
    for (const topic of [undefined, 'build']) {
      const ids = topic ? [a, b, e, f] : [a, b, c, d, e, f];
      for (const latest of [undefined, true] as const) {
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = mgr.summary({ target, topic, latest, limit: 2, cursor });
          seen.push(...(page.subjects?.map(s => s.id) ?? page.groups.flatMap(g => g.ids)));
          cursor = page.hasMore ? page.nextCursor : undefined;
        } while (cursor);
        expect(seen).toEqual(latest ? [...ids].reverse() : ids);
      }
    }
    expect(mgr.summary({ target })).toEqual(preview);
    expect(mgr.claimBatch(target, 10, ['tell']).items.map(i => i.id)).toEqual([a, c]);
    expect(mgr.summary({ target }).count).toBe(4);
    expect(mgr.readItem(target, d)?.body).toBe(session.body);
    expect(mgr.summary({ target }).count).toBe(3);
    expect(mgr.claimBatch(target, 10, ['session'], undefined, 'build').items.map(i => i.id)).toEqual([b, e, f]);
    expect(mgr.summary({ target }).count).toBe(0);
    mgr.close();
  });

  it('pages 346 quiet tells backwards across arrivals without waking or consuming #RF-24', () => {
    const wakes: string[] = [];
    const mgr = new ListenManager({
      mayWake: () => true, mayDeliverDirect: () => true,
      onWake: target => { wakes.push(target); return 'delivered'; },
    });
    mgr.start();
    const target = 's:lead';
    const ids = Array.from({ length: 346 }, (_, i) => {
      const r = mgr.enqueue({
        ...progress(target, i === 345 ? 'x'.repeat(300) : 'same', i >= 47 ? 'refs' : 'other'),
        clientId: 'row-' + i, from: 's:sender-' + (i % 3),
      });
      if (!r.ok) throw new Error(r.message);
      return r.item.id;
    });
    const first = mgr.summary({ target, latest: true });
    expect(first.count).toBe(12);
    expect(first.subjects![0]!.summary).toBe('x'.repeat(239) + '…');
    expect(JSON.stringify(first)).not.toContain('details of');
    expect(first.groups[0]!.sample.id).toBe(ids.at(-1));
    expect(mgr.summary({ target, latest: true, topic: 'other', limit: 100 }).groups[0]!.ids).toEqual(ids.slice(0, 47).reverse());
    const { topic: _topic, ...arrival } = progress(target, 'arrival');
    expect(mgr.enqueue(arrival).ok).toBe(true);
    const untagged = mgr.summary({ target, latest: true, limit: 1 });
    expect(untagged.groups).toMatchObject([{ from: arrival.from, sample: { summary: 'arrival' } }]);
    expect(untagged.subjects![0]).not.toHaveProperty('topic');
    const seen = first.subjects!.map(s => s.id);
    let page = first;
    while (page.hasMore && seen.length <= ids.length) {
      expect(page.nextCursor).toMatch(/^b[0-9]+$/);
      page = mgr.summary({ target, latest: true, cursor: page.nextCursor, limit: 100 });
      seen.push(...page.subjects!.map(s => s.id));
    }
    expect(page.nextCursor).toBeUndefined();
    expect(seen).toEqual(ids.reverse());
    mgr.retryDeferred();
    expect(mgr.pendingCount(target)).toBe(347);
    expect(wakes).toEqual([]);
    mgr.close();
  });

  it('interleaves quiet, listener-typed and held urgent tells in sequence and never claims the same ids twice #RF-17 #RF-24', async () => {
    const mgr = new ListenManager();
    const target = 's:reader';
    const items = ['quiet', 'typed', 'urgent', 'last'].map((s) => {
      const r = mgr.enqueue({ ...progress(target, s), ...(s === 'urgent' ? { urgent: true } : {}) });
      if (!r.ok) throw new Error(r.message);
      return r.item;
    });
    const typed = items[1]!.id;
    mgr.markDelivered([typed], 123, false, 'listen');
    mgr.markTyped([typed]);
    expect(mgr.summary({ target })).toMatchObject({ count: 4, groups: [{ ids: items.map((i) => i.id), sample: { summary: 'urgent', urgent: true } }] });
    expect(mgr.summary({ target, latest: true, topic: 'build' })).toMatchObject({
      subjects: items.map(i => ({ id: i.id })).reverse(),
      groups: [{ sample: { summary: 'urgent', urgent: true } }],
    });
    const pull = () => mgr.next(target, { maxBatch: 2, kinds: ['tell'] });
    const batches = await Promise.all([pull(), pull(), pull()]);
    expect(batches.map((b) => b.items.map((i) => i.summary))).toEqual([['quiet', 'typed'], ['urgent', 'last'], []]);
    expect(mgr.readItem(target, typed)).toMatchObject({ deliveredAt: 123, body: 'details of typed' });
    expect(mgr.delivery(typed)?.mode).toBe('listen');
    expect(mgr.summary({ target }).count).toBe(0);
    mgr.close();
  });

  it('gives a matching long poll priority over urgency and bypasses stale grace and nonmatching polls #RF-24', async () => {
    const wakes: string[] = [];
    const mgr = new ListenManager({
      mayWake: () => true,
      onWake: (_, batch) => { wakes.push(...batch.map((i) => i.summary)); return 'delivered'; },
    });
    mgr.start();
    const target = 's:waiting';
    const pull = mgr.next(target, { waitMs: 2_000, topic: 'build', kinds: ['tell'] });
    mgr.enqueue({ ...progress(target, 'other', 'test'), urgent: true });
    mgr.enqueue({ ...progress(target, 'for poll'), urgent: true });
    expect((await pull).items).toMatchObject([{ summary: 'for poll' }]);
    mgr.enqueue({ ...progress(target, 'after poll'), urgent: true });
    await mgr.idle();
    expect(wakes).toEqual(['other', 'after poll']);
    expect(mgr.pendingCount(target)).toBe(0);
    mgr.close();
  });
});

it.each(['input', 'line'] as const)('excludes quiet answers from %s push, hints and the interactive cap after restart', async (via) => {
  const path = tempDb();
  const target = 's:asker';
  const input = { target, from: 's:worker', kind: 'session', expect: 'none', event: 'turn', skipRateCheck: true } as const;
  const first = new ListenManager({ path });
  for (let i = 0; i < first.limits.pendingCap; i++) {
    expect(first.enqueue({ ...input, requestId: 'a' + i, summary: 'ordinary' }).ok).toBe(true);
  }
  for (let i = 0; i < 60; i++) {
    expect(first.enqueue({ ...input, requestId: 'q' + i, summary: 'quiet', replyMode: 'quiet', topic: 'report', ask: { itemId: 'li_q' + i } }).ok).toBe(true);
  }
  expect(first.claimBatch(target, 1, ['session'], undefined, 'report').items[0]?.requestId).toBe('q0');
  expect(first.claimBatch(target, 50, ['session'], undefined, undefined, 'missing').items).toEqual([]);
  for (let i = 0; i < first.limits.pendingCap; i++) expect(first.claimBatch(target, 1, ['session']).items[0]?.summary).toBe('ordinary');
  first.close();
  const seen: string[] = [];
  const mgr = new ListenManager({
    path, mayWake: () => true,
    onWake: (_, items) => { seen.push(...items.map(i => i.summary)); return 'delivered'; },
    onDeliver: (_, items) => { seen.push(...items.map(i => i.summary)); return 'delivered'; },
  });
  mgr.start();
  mgr.addListener({ target, channel: { via }, kinds: ['tell', 'session'], madeBy: 'cli' });
  const later = mgr.enqueue({ ...input, requestId: 'new', summary: 'ordinary' });
  if (!later.ok) throw new Error(later.message);
  expect(mgr.quietHint(target, [later.item.id])).toBeUndefined();
  await mgr.idleTarget(target);
  expect(seen).toEqual(['ordinary']);
  expect(mgr.pendingCount(target)).toBe(59);
  mgr.close();
});
