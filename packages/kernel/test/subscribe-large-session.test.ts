import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type SessionEvent } from '@agents-io/protocol';
import { Hub, MemorySessionLog, SqliteSessionLog, passes, withholding, type EventDraft } from '@agents-io/session';
import { ExternalView, kernelContext, replay, type ExternalSource, type KernelBackend } from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'aio-sub-large-'));
  dirs.push(d);
  return d;
}

/** Seed a realistic SQLite v4 session with `totalEvents` durable events, checkpointed and closed. */
function seedLargeSqliteSession(
  dbPath: string,
  sessionKey: string,
  totalEvents: number,
  opts: { checkedFirstTurn?: boolean; includeInternalEvery?: number } = {},
): void {
  const log = new SqliteSessionLog({ path: dbPath });
  const db = log.db;
  const insertEv = db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, ?, ?)');
  const baseTs = Date.now() - 3_600_000;
  const payload = 'p'.repeat(240);

  // Trigger clean one-time v4 backfill on reopen so session_heads / has_checked reflect all seeded rows.
  db.exec('DELETE FROM aio_fast_start_meta');
  db.exec('BEGIN IMMEDIATE');
  try {
    let seq = 0;
    const push = (body: SessionEvent['body'], extra: Partial<SessionEvent> = {}) => {
      seq++;
      const ev: SessionEvent = {
        v: PROTOCOL_VERSION,
        sessionKey,
        seq,
        harness: 'fake',
        generation: 1,
        visibility: 'participants',
        ts: baseTs + seq * 10,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        ...extra,
        body,
      };
      insertEv.run(sessionKey, seq, JSON.stringify(ev));
    };
    let turnIdx = 0;
    while (seq < totalEvents) {
      turnIdx++;
      const tid = `t_${turnIdx}`;
      const isChecked = opts.checkedFirstTurn === true && turnIdx === 1;
      push(
        {
          t: 'turn.started',
          turnId: tid,
          inputIds: [`in_${turnIdx}`],
          replyRoute: { channel: 'fake', account: 'default', conversationId: 'c1' },
          ...(isChecked ? { checked: true } : {}),
        },
        { turnId: tid },
      );
      if (seq >= totalEvents) break;
      if (opts.includeInternalEvery && turnIdx % opts.includeInternalEvery === 0) {
        push(
          { t: 'item.started', item: { itemId: `hook_${turnIdx}`, type: 'hook_prompt', title: 'hook', status: 'running' } },
          { turnId: tid, visibility: 'internal' },
        );
        if (seq >= totalEvents) break;
      }
      push(
        { t: 'item.started', item: { itemId: `it_${turnIdx}`, type: 'tool', title: `Tool ${turnIdx}`, status: 'running', inputSummary: payload } },
        { turnId: tid },
      );
      if (seq >= totalEvents) break;
      push(
        { t: 'item.completed', item: { itemId: `it_${turnIdx}`, type: 'tool', title: `Tool ${turnIdx}`, status: 'completed', result: { ok: true, preview: payload } } },
        { turnId: tid },
      );
      if (seq >= totalEvents) break;
      push({ t: 'text.snapshot', text: `Answer ${turnIdx}: ${payload}`, final: true }, { turnId: tid, audience: 'answer' });
      if (seq >= totalEvents) break;
      push({ t: 'turn.completed', turnId: tid, status: 'completed' }, { turnId: tid });
      if (isChecked && seq < totalEvents) {
        push(
          {
            t: 'delivery.settled',
            operationId: `op_${turnIdx}`,
            route: { channel: 'fake', account: 'default', conversationId: 'c1' },
            result: 'delivered',
            kind: 'reply',
            turnId: tid,
          },
          { turnId: tid },
        );
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  log.close();

  // Complete one-time v4 backfill and checkpoint so subsequent opens measure steady-state runtime.
  const backfill = new SqliteSessionLog({ path: dbPath });
  backfill.checkpoint('TRUNCATE');
  backfill.close();
}

function makeBackend(
  log: SqliteSessionLog | MemorySessionLog,
  hub: Hub,
  onRead?: (sessionKey: string, fromSeq: number, count: number) => void,
  onReadBefore?: (sessionKey: string, beforeSeq: number, limit: number, count: number) => void,
): KernelBackend {
  return {
    ready: () => true,
    log: () => {},
    events: (key, fromSeq) => {
      const evs = log.read(key, fromSeq);
      onRead?.(key, fromSeq, evs.length);
      return evs;
    },
    readBefore: (key, beforeSeq, limit) => {
      const page = log.readBefore(key, beforeSeq, limit);
      onReadBefore?.(key, beforeSeq, limit, page.events.length);
      return page;
    },
    head: (key) => log.head(key),
    hasChecked: (key) => log.hasChecked(key),
    subscribe: (key, fromSeq) => hub.subscribe({ sessionKey: key, tier: 'full', ...(fromSeq !== undefined ? { fromSeq } : {}) }),
  } as unknown as KernelBackend;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

describe('external subscription replay on large sessions (length-independent bound)', () => {
  it('subscribeExternal from head-500 on 10,000 vs 100,000 SQLite events reads only the window, matches full-scan output, and keeps latency independent of session length #DL-7 #LN-10', () => {
    const key = 'observe:large/s1';
    const windowSize = 500;

    const measure = (totalEvents: number) => {
      const dbPath = join(tmpDir(), `log-${totalEvents}.sqlite`);
      seedLargeSqliteSession(dbPath, key, totalEvents, { includeInternalEvery: 20 });

      // Cold reopen: simulates a host handling a subscribe for a session not yet hydrated in memory.
      const log = new SqliteSessionLog({ path: dbPath });
      try {
        const hub = new Hub(log);
        const head = log.head(key);
        expect(head).toBe(totalEvents);
        const fromSeq = head - windowSize;

        let readCalls = 0;
        let rowsRead = 0;
        const ctx = kernelContext(
          'probe',
          makeBackend(log, hub, (_k, _from, count) => {
            readCalls++;
            rowsRead += count;
          }),
        );

        const cpuTimes: number[] = [];
        const wallTimes: number[] = [];
        let firstReplayed: SessionEvent[] = [];
        let firstHead = 0;
        for (let i = 0; i < 5; i++) {
          readCalls = 0;
          rowsRead = 0;
          const wall0 = performance.now();
          const cpu0 = process.cpuUsage();
          const sub = ctx.subscribeExternal(key, { fromSeq });
          const cpu = process.cpuUsage(cpu0);
          const wallMs = performance.now() - wall0;
          const cpuMs = (cpu.user + cpu.system) / 1000;
          if (i === 0) {
            firstReplayed = sub.replayed;
            firstHead = sub.head;
          }
          expect(readCalls).toBe(1);
          expect(rowsRead).toBe(windowSize);
          sub.close();
          cpuTimes.push(cpuMs);
          wallTimes.push(wallMs);
        }

        // Verify bit-for-bit parity with the full-scan reference implementation.
        const all = log.read(key, 0);
        const expected = all.filter((e) => e.seq > fromSeq && passes(e, 'full'));
        expect(firstHead).toBe(head);
        expect(firstReplayed).toEqual(expected);

        // ExternalView alone on a clean session must read 0 event rows on construction.
        readCalls = 0;
        rowsRead = 0;
        const source: ExternalSource = {
          events: (k, f) => {
            const evs = log.read(k, f ?? 0);
            readCalls++;
            rowsRead += evs.length;
            return evs;
          },
          head: (k) => log.head(k),
          hasChecked: (k) => log.hasChecked(k),
          subscribe: (k, o) => hub.subscribe({ sessionKey: k, tier: 'full', ...(o?.fromSeq !== undefined ? { fromSeq: o.fromSeq } : {}) }),
        };
        const view = new ExternalView(source, key, { fromSeq: head });
        view.close();
        expect(readCalls).toBe(0);
        expect(rowsRead).toBe(0);

        return { medianCpuMs: median(cpuTimes), coldCpuMs: cpuTimes[0]!, medianWallMs: median(wallTimes) };
      } finally {
        log.close();
      }
    };

    const m10k = measure(10_000);
    const m100k = measure(100_000);

    // Explicit length-independence bound: 10x larger session (100k vs 10k) stays under 100 ms CPU
    // and within 2.5x of 10k (process CPU time avoids OS scheduler noise under CPU saturation).
    expect(m10k.medianCpuMs).toBeLessThan(100);
    expect(m100k.medianCpuMs).toBeLessThan(100);
    expect(m100k.coldCpuMs).toBeLessThan(150);
    expect(m100k.medianCpuMs / Math.max(m10k.medianCpuMs, 10)).toBeLessThan(2.5);
    expect(m10k.medianWallMs).toBeLessThan(2500);
    expect(m100k.medianWallMs).toBeLessThan(2500);
  }, 90_000);

  it('a clean ExternalView stays zero-read on live unchecked events, reads only the gap on internal events, and lazily hydrates when a live checked turn begins #DL-7', async () => {
    const log = new MemorySessionLog();
    const hub = new Hub(log);
    const key = 's:live-transition';
    const route = { channel: 'fake', account: 'default', conversationId: 'g1' };
    const add = (turnId: string, body: SessionEvent['body'], extra: Partial<EventDraft> = {}) =>
      hub.append(key, {
        ts: 0,
        level: 'primary',
        audience: body.t.startsWith('text.') ? 'answer' : 'status',
        durability: body.t === 'text.delta' ? 'ephemeral' : 'durable',
        turnId,
        body,
        ...extra,
      } as EventDraft);

    // Seed 500 unchecked durable events before subscribing.
    for (let i = 1; i <= 100; i++) {
      const tid = `t${i}`;
      add(tid, { t: 'turn.started', turnId: tid, inputIds: [`in_${i}`], replyRoute: route });
      add(tid, { t: 'item.started', item: { itemId: `it_${i}`, type: 'tool', title: 'tool', status: 'running' } });
      add(tid, { t: 'item.completed', item: { itemId: `it_${i}`, type: 'tool', title: 'tool', status: 'completed' } });
      add(tid, { t: 'text.snapshot', text: `ok-${i}`, final: true });
      add(tid, { t: 'turn.completed', turnId: tid, status: 'completed' });
    }
    const headBefore = log.head(key);

    const readLog: { fromSeq: number; count: number }[] = [];
    const ctx = kernelContext(
      'probe',
      makeBackend(log, hub, (_k, fromSeq, count) => {
        readLog.push({ fromSeq, count });
      }),
    );

    const sub = ctx.subscribeExternal(key, { fromSeq: headBefore - 20 });
    expect(sub.replayed).toHaveLength(20);
    expect(readLog).toEqual([{ fromSeq: headBefore - 20, count: 20 }]);

    const got: SessionEvent[] = [];
    const iter = sub[Symbol.asyncIterator]();
    const drain = async (expectedCount: number) => {
      while (got.length < expectedCount) {
        const next = await iter.next();
        if (next.done) break;
        got.push(next.value);
      }
    };

    // 1. Unchecked live turn with consecutive seqs: zero DB reads.
    add('live1', { t: 'turn.started', turnId: 'live1', inputIds: ['in_l1'], replyRoute: route });
    add('live1', { t: 'text.delta', stream: 'answer', delta: 'hello ' });
    add('live1', { t: 'text.snapshot', text: 'hello world', final: true });
    add('live1', { t: 'turn.completed', turnId: 'live1', status: 'completed' });
    await drain(4);
    expect(readLog).toHaveLength(1);

    // 2. Internal event creates a seq gap on a still-clean session: reads ONLY the gap, NOT from seq 0.
    add('live2', { t: 'turn.started', turnId: 'live2', inputIds: ['in_l2'], replyRoute: route });
    add('live2', { t: 'item.started', item: { itemId: 'hook_1', type: 'hook_prompt', title: 'hook', status: 'running' } }, { visibility: 'internal' });
    add('live2', { t: 'text.snapshot', text: 'after gap', final: true });
    add('live2', { t: 'turn.completed', turnId: 'live2', status: 'completed' });
    await drain(7);
    expect(readLog).toHaveLength(2);
    expect(readLog[1]!.fromSeq).toBeGreaterThan(headBefore);
    expect(readLog[1]!.count).toBeLessThanOrEqual(4);

    // 3. First checked turn arrives live: lazy hydration kicks in, drops deltas, withholds until settled.
    add('chk1', { t: 'turn.started', turnId: 'chk1', inputIds: ['in_c1'], replyRoute: route, checked: true });
    add('chk1', { t: 'text.delta', stream: 'answer', delta: 'secret-delta' });
    add('chk1', { t: 'text.snapshot', text: 'secret-final', final: true });
    add('chk1', { t: 'turn.completed', turnId: 'chk1', status: 'completed' });
    // Only turn.started is released before delivery.settled.
    await drain(8);
    expect(got.at(-1)!.body.t).toBe('turn.started');
    expect(readLog.at(-1)!.fromSeq).toBe(0);

    // Settle as delivered: text.snapshot, turn.completed, delivery.settled release in order without the delta.
    add('chk1', { t: 'delivery.settled', operationId: 'op_c1', route, result: 'delivered', kind: 'reply', turnId: 'chk1' });
    await drain(11);
    const texts = got.flatMap((e) => (e.body.t === 'text.snapshot' ? [e.body.text] : e.body.t === 'text.delta' ? [e.body.delta] : []));
    expect(texts).toEqual(['hello ', 'hello world', 'after gap', 'secret-final']);
    sub.close();
  });

  it('checked sessions reuse preFold so subscribeExternal scans at most once and matches reference withholding #DL-7', () => {
    const dbPath = join(tmpDir(), 'log-checked.sqlite');
    const key = 's:checked-single-scan';
    seedLargeSqliteSession(dbPath, key, 1000, { checkedFirstTurn: true, includeInternalEvery: 10 });

    const log = new SqliteSessionLog({ path: dbPath });
    try {
      const hub = new Hub(log);
      expect(log.hasChecked(key)).toBe(true);
      let readCalls = 0;
      const ctx = kernelContext(
        'probe',
        makeBackend(log, hub, () => {
          readCalls++;
        }),
      );
      const fromSeq = 500;
      const sub = ctx.subscribeExternal(key, { fromSeq });
      expect(readCalls).toBe(1);

      const all = log.read(key, 0);
      const w = withholding(all);
      const expected = all.filter((e) => e.seq > fromSeq && passes(e, 'full') && w.of(e) === undefined);
      expect(sub.replayed).toEqual(expected);
      expect(sub.head).toBe(log.head(key));
      sub.close();

      // Also check replay() when fromSeq >= head on a clean session.
      const cleanKey = 's:clean-at-head';
      hub.append(cleanKey, { ts: 1, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.state', state: 'idle' } });
      const src: ExternalSource = {
        events: (k, f) => log.read(k, f ?? 0),
        head: (k) => log.head(k),
        hasChecked: (k) => log.hasChecked(k),
        subscribe: (k, o) => hub.subscribe({ sessionKey: k, tier: 'full', ...(o?.fromSeq !== undefined ? { fromSeq: o.fromSeq } : {}) }),
      };
      expect(replay(src, cleanKey, 1)).toEqual({ shown: [], waiting: [], head: 1 });
      expect(replay(src, cleanKey, 99)).toEqual({ shown: [], waiting: [], head: 1 });
      expect(replay(src, 's:empty', 0)).toEqual({ shown: [], waiting: [], head: 0 });
    } finally {
      log.close();
    }
  });

  it('subscribeExternal with tail on fromSeq=0 bounds 10,000 vs 100,000 SQLite events to O(tail) reads and length-independent latency #DL-7 #LN-10', () => {
    const key = 'observe:large/tail';
    const tail = 500;

    const measure = (totalEvents: number) => {
      const dbPath = join(tmpDir(), `log-tail-${totalEvents}.sqlite`);
      seedLargeSqliteSession(dbPath, key, totalEvents, { includeInternalEvery: 20 });

      const log = new SqliteSessionLog({ path: dbPath });
      try {
        const hub = new Hub(log);
        const head = log.head(key);
        expect(head).toBe(totalEvents);

        let forwardReads = 0;
        let backwardReads = 0;
        let backwardRows = 0;
        // Also spy on log.read directly to confirm Hub.subscribe catchUp makes 0 reads at head.
        const origLogRead = log.read.bind(log);
        let rawLogReads = 0;
        log.read = ((...args: Parameters<typeof log.read>) => {
          rawLogReads++;
          return origLogRead(...args);
        }) as typeof log.read;

        const ctx = kernelContext(
          'probe',
          makeBackend(
            log,
            hub,
            () => {
              forwardReads++;
            },
            (_k, _before, _limit, count) => {
              backwardReads++;
              backwardRows += count;
            },
          ),
        );

        const cpuTimes: number[] = [];
        const wallTimes: number[] = [];
        let firstReplayed: readonly SessionEvent[] = [];
        let firstHead = 0;
        let firstTruncated: boolean | undefined;
        for (let i = 0; i < 5; i++) {
          forwardReads = 0;
          backwardReads = 0;
          backwardRows = 0;
          rawLogReads = 0;
          const wall0 = performance.now();
          const cpu0 = process.cpuUsage();
          const sub = ctx.subscribeExternal(key, { fromSeq: 0, tail });
          const cpu = process.cpuUsage(cpu0);
          const wallMs = performance.now() - wall0;
          const cpuMs = (cpu.user + cpu.system) / 1000;
          if (i === 0) {
            firstReplayed = sub.replayed;
            firstHead = sub.head;
            firstTruncated = sub.truncated;
          }
          expect(forwardReads).toBe(0);
          expect(rawLogReads).toBe(0);
          expect(backwardReads).toBe(1);
          expect(backwardRows).toBeLessThanOrEqual(tail + 100);
          expect(sub.truncated).toBe(true);
          sub.close();
          cpuTimes.push(cpuMs);
          wallTimes.push(wallMs);
        }

        // Bit-for-bit parity with full-scan tail.
        const all = origLogRead(key, 0);
        const expected = all.filter((e) => passes(e, 'full')).slice(-tail);
        expect(firstHead).toBe(head);
        expect(firstTruncated).toBe(true);
        expect(firstReplayed).toEqual(expected);

        // Subscribing at head with or without tail performs 0 log reads (including Sub.catchUp).
        forwardReads = 0;
        backwardReads = 0;
        rawLogReads = 0;
        const atHead = ctx.subscribeExternal(key, { fromSeq: head, tail });
        expect(atHead.replayed).toEqual([]);
        expect(atHead.head).toBe(head);
        expect(atHead.truncated).toBeUndefined();
        expect(forwardReads).toBe(0);
        expect(backwardReads).toBe(0);
        expect(rawLogReads).toBe(0);
        atHead.close();

        return { medianCpuMs: median(cpuTimes), coldCpuMs: cpuTimes[0]!, medianWallMs: median(wallTimes) };
      } finally {
        log.close();
      }
    };

    const m10k = measure(10_000);
    const m100k = measure(100_000);

    expect(m10k.medianCpuMs).toBeLessThan(100);
    expect(m100k.medianCpuMs).toBeLessThan(100);
    expect(m100k.coldCpuMs).toBeLessThan(150);
    expect(m100k.medianCpuMs / Math.max(m10k.medianCpuMs, 10)).toBeLessThan(2.5);
    expect(m10k.medianWallMs).toBeLessThan(2500);
    expect(m100k.medianWallMs).toBeLessThan(2500);
  }, 90_000);

  it('subscribeExternal with tail validates arguments, omits truncated when nothing was cut, and preserves checked waiting release #DL-7', async () => {
    const log = new MemorySessionLog();
    const hub = new Hub(log);
    const key = 's:tail-edge';
    const route = { channel: 'fake', account: 'default', conversationId: 'g1' };
    const add = (turnId: string, body: SessionEvent['body'], extra: Partial<EventDraft> = {}) =>
      hub.append(key, {
        ts: 0,
        level: 'primary',
        audience: body.t.startsWith('text.') ? 'answer' : 'status',
        durability: 'durable',
        turnId,
        body,
        ...extra,
      } as EventDraft);

    for (let i = 1; i <= 30; i++) {
      const tid = `t${i}`;
      add(tid, { t: 'turn.started', turnId: tid, inputIds: [`in_${i}`], replyRoute: route });
      add(tid, { t: 'text.snapshot', text: `msg-${i}`, final: true });
      add(tid, { t: 'turn.completed', turnId: tid, status: 'completed' });
    }

    const ctx = kernelContext('probe', makeBackend(log, hub));
    expect(() => ctx.subscribeExternal(key, { fromSeq: 0, tail: 0 })).toThrow(/tail/);
    expect(() => ctx.subscribeExternal(key, { fromSeq: 0, tail: -5 })).toThrow(/tail/);
    expect(() => ctx.subscribeExternal(key, { fromSeq: 0, tail: 1.5 })).toThrow(/tail/);

    // tail >= total eligible: truncated omitted, all events returned.
    const full = ctx.subscribeExternal(key, { fromSeq: 0, tail: 90 });
    expect(full.replayed).toHaveLength(90);
    expect(full.truncated).toBeUndefined();
    full.close();

    // Checked session with an in-flight withheld turn at the end: tail caps replayed, waiting still releases live.
    add('chk', { t: 'turn.started', turnId: 'chk', inputIds: ['in_c'], replyRoute: route, checked: true });
    add('chk', { t: 'text.snapshot', text: 'held-until-settled', final: true });
    add('chk', { t: 'turn.completed', turnId: 'chk', status: 'completed' });

    const sub = ctx.subscribeExternal(key, { fromSeq: 0, tail: 10 });
    expect(sub.replayed).toHaveLength(10);
    expect(sub.truncated).toBe(true);
    // All events of the unchecked turns up to t30 are shown; the in-flight checked turn waits.
    expect(sub.replayed.at(-1)!.body.t).toBe('turn.completed');
    expect(sub.replayed.at(-1)!.turnId).toBe('t30');

    const iter = sub[Symbol.asyncIterator]();
    add('chk', { t: 'delivery.settled', operationId: 'op_c', route, result: 'delivered', kind: 'reply', turnId: 'chk' });
    const released: SessionEvent[] = [];
    for (let i = 0; i < 4; i++) {
      const n = await iter.next();
      expect(n.done).toBe(false);
      released.push(n.value);
    }
    expect(released.map((e) => e.body.t)).toEqual(['turn.started', 'text.snapshot', 'turn.completed', 'delivery.settled']);
    sub.close();
  });
});
