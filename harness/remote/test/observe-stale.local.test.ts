import { describe, expect, it } from 'vitest';
import type { ExecObserved, KernelContext } from '@agents-io/protocol';
import { placementMachines } from '../src/feature.js';
import { adoptObservedSession, AUTO_ADOPT_MAX_CONCURRENT, clearAutoAdopt, formatObservedJson, reconcileAutoAdopt } from '../src/observe.js';
import { enrolled, FakeLink, hello, newHost } from './helpers.js';

/*
 * The host keeps a machine's list of terminal agents when its executor cannot confirm it: a
 * restarted executor that has not listed yet (`hello` with `observedState: "unknown"`, no list) never
 * replaces it with an empty one; it is marked stale until a list comes. A kept list the executor
 * marks stale (its scans fail) carries `stale` and `scannedAt` to `aio observe --json`.
 */

const entry = (n: number): ExecObserved => ({
  ref: `d_aaaaaaaaa${n}`,
  harness: 'observe-claude',
  kind: 'claude-code',
  nativeId: `5b1e0c2a-111${n}-4c2d-9e3f-0a1b2c3d4e5f`,
  bound: true,
  live: true,
  startedAt: 1,
  where: { mux: 'none' },
  state: 'idle',
  input: 'none',
});

const inPane = (n: number): ExecObserved => ({
  ...entry(n), input: 'pane', where: { mux: 'herdr', server: 'work', pane: `w1:p${n}`, tabId: `w1:t${n}` },
});

describe('a kept list of terminal agents on the host', () => {
  it('keeps stale and non-live entries out of placement, automatic adoption and driven re-follow #SI-7 #OV-8', async ({ onTestFinished }) => {
    const { db, host } = newHost();
    const { machineId } = await enrolled(host);
    const link = new FakeLink(host, machineId);
    const opened: string[] = [];
    const kernel = {
      lanes: { open: async (key: string) => { opened.push(key); } },
      reopenDrivenPane: async (key: string) => { opened.push(key); return true; },
    } as unknown as KernelContext;
    onTestFinished(() => {
      clearAutoAdopt(kernel);
      link.close(1001, 'done');
      db.close();
    });
    link.connect(hello());
    const driven = { ...entry(1), where: { mux: 'herdr', server: 'work', pane: 'w1:p1' } };
    const row = host.pin('worker', '@box-a/claude', host.machine('box-a')!);
    host.setBinding(row.bid, { esid: `e_${'a'.repeat(26)}`, nativeId: driven.nativeId });
    host.observed(link, { t: 'observed', rev: 2, list: [driven, entry(2)], stale: { since: 1, reason: 'ps failed' } });
    reconcileAutoAdopt(kernel, host);
    expect(placementMachines(host)[0]).not.toHaveProperty('observed');
    expect(opened).toEqual([]);
    host.observed(link, { t: 'observed', rev: 3, list: [driven, entry(2)].map((e) => ({ ...e, live: false })) });
    reconcileAutoAdopt(kernel, host);
    expect(placementMachines(host)[0]!.observed).toEqual([]);
    expect(opened).toEqual([]);
    host.observed(link, { t: 'observed', rev: 4, list: [driven] });
    reconcileAutoAdopt(kernel, host);
    expect(opened).toEqual(['worker']);
    expect(host.observeRows()).toHaveLength(0);
  });

  it('an unscanned or stale empty list cannot certify absence, a clean empty list can #SI-7', async ({ onTestFinished }) => {
    const { db, host } = newHost();
    const { machineId } = await enrolled(host);
    const link = new FakeLink(host, machineId);
    onTestFinished(() => { link.close(1001, 'done'); db.close(); });
    link.connect(hello({ observedState: 'unknown' }));
    expect(placementMachines(host)[0]).not.toHaveProperty('observed');
    host.observed(link, { t: 'observed', rev: 1, list: [], stale: { since: 10, reason: 'ps failed' } });
    expect(placementMachines(host)[0]).not.toHaveProperty('observed');
    host.observed(link, { t: 'observed', rev: 1, list: [] });
    expect(placementMachines(host)[0]!.observed).toEqual([]);
  });

  it('scopes automatic ownership by server and ignores retained, unbound and forgotten rivals at startup #OV-8 #RS-10', async ({ onTestFinished }) => {
    const { db, host } = newHost();
    const { machineId } = await enrolled(host);
    const link = new FakeLink(host, machineId);
    const opened: string[] = [];
    const kernel = {
      lanes: { open: async (key: string) => { opened.push(key); } },
    } as unknown as KernelContext;
    onTestFinished(() => { clearAutoAdopt(kernel); link.close(1001, 'done'); db.close(); });
    const current = inPane(1);
    const forgotten = { ...entry(2), where: current.where };
    const elsewhere = { ...entry(3), where: { ...current.where, server: 'default' } };
    const tmux = { ...entry(4), where: { mux: 'tmux', pane: '%1' } };
    const plain = entry(5);
    link.connect(hello({ observedRev: 1, observed: [
      { ...current, bound: false, ref: 'd_unbound' }, forgotten,
      { ...current, herdrStale: true, ref: 'd_retained' },
      { ...current, nativeId: `${machineId}/${current.nativeId}`, conversationId: current.nativeId },
      elsewhere, tmux, plain,
    ] }));
    host.adoptObserved({ sessionKey: 'forgotten', machineId, harness: forgotten.harness, nativeId: forgotten.nativeId!, by: 'test' });
    host.observeEnded('forgotten', 'forgotten');
    // Reconcile the stored snapshot without a new frame. Only the four fresh owners qualify.
    reconcileAutoAdopt(kernel, host);
    expect(opened).toHaveLength(4);
    for (const e of [current, elsewhere, tmux, plain]) {
      const hit = host.findLiveObservedByMachineId(machineId, e.ref, e.nativeId!);
      expect(hit).toMatchObject({ nativeId: e.nativeId, where: e.where });
      expect(opened).toContain(hit?.session);
    }
    expect(host.observeRow('forgotten')?.forgotten_at).not.toBeNull();
    expect(host.findLiveObservedByMachineId(machineId, 'd_retained', current.nativeId!)).toBeUndefined();
    // A second current, bound claimant of the very same pane is different.
    host.observed(link, { t: 'observed', rev: 2, list: [current, { ...entry(6), where: current.where }, elsewhere] });
    expect(host.findLiveObservedByMachineId(machineId, current.ref, current.nativeId!)).toBeUndefined();
    expect(host.findLiveObservedByMachineId(machineId, elsewhere.ref, elsewhere.nativeId!)).toBeDefined();
  });

  it('a partial herdr scan retains diagnostics without authorizing a pane, adoption, re-follow or RPC witness #SI-7 #OV-8 #RF-19', async ({ onTestFinished }) => {
    const { db, host } = newHost();
    const { machineId } = await enrolled(host);
    const link = new FakeLink(host, machineId);
    const opened: string[] = [];
    const reopened: string[] = [];
    const kernel = {
      lanes: { open: async (key: string) => { opened.push(key); } },
      reopenDrivenPane: async (key: string) => { reopened.push(key); return true; },
    } as unknown as KernelContext;
    onTestFinished(() => { clearAutoAdopt(kernel); link.close(1001, 'done'); db.close(); });
    const driven = inPane(1), manual = inPane(2), fresh = inPane(3);
    const row = host.pin('worker', '@box-a/claude', host.machine('box-a')!);
    host.setBinding(row.bid, { nativeId: driven.nativeId });
    const retained = [driven, manual].map((e) => ({ ...e, herdrStale: true }));
    link.connect(hello({ observedRev: 1, observed: [...retained, fresh] }));
    reconcileAutoAdopt(kernel, host, machineId);
    expect(reopened).toEqual([]);
    expect(opened).toHaveLength(1);
    expect(host.observeRows().map((r) => JSON.parse(r.native_ids))).toEqual([[fresh.nativeId]]);
    const json = formatObservedJson(host.observedLists());
    expect(json.entries[0]).toMatchObject({
      stale: null, herdrStale: true, where: driven.where, executorBound: true, bound: false, adoptable: false, whyNot: 'stale',
    });
    expect(json.entries[1]).toMatchObject({ herdrStale: true, where: manual.where, adoptable: false });
    const projected = placementMachines(host)[0]!.observed!;
    for (const e of projected.slice(0, 2)) {
      expect(e).toMatchObject({ bound: false, chat: { status: 'not_readable', reason: 'stale' }, state: 'unknown', input: 'none' });
      expect(e.where).toEqual({ mux: 'herdr' });
      for (const key of ['sessionKey', 'nativeId', 'conversationId', 'pane', 'tab']) expect(e).not.toHaveProperty(key);
    }
    expect(projected[2]).toMatchObject({ bound: true, sessionKey: opened[0], pane: { server: 'work', id: 'w1:p3' }, tab: { id: 'w1:t3' } });
    expect(host.findLiveObservedByMachineId(machineId, manual.ref, manual.nativeId!)).toBeUndefined();
    expect(await adoptObservedSession(kernel, host, { machine: 'box-a', pane: { server: 'work', id: 'w1:p2' }, waitForBound: false }))
      .toMatchObject({ ok: false, detail: { reason: 'stale' } });
    expect(opened).toHaveLength(1);

    host.observed(link, { t: 'observed', rev: 2, list: [driven, manual, fresh] });
    reconcileAutoAdopt(kernel, host, machineId);
    expect(reopened).toEqual(['worker']);
    expect(opened).toHaveLength(2);
    expect(host.findLiveObservedByMachineId(machineId, manual.ref, manual.nativeId!)).toMatchObject({ session: opened[1] });
    expect(placementMachines(host)[0]!.observed![0]).toMatchObject({ bound: true, sessionKey: 'worker', pane: { id: 'w1:p1' } });
  });

  it('rechecks queued manual and driven entries after a partial scan and retries only fresh unique holders #RS-10', async ({ onTestFinished }) => {
    const { db, host } = newHost();
    const { machineId } = await enrolled(host);
    const link = new FakeLink(host, machineId);
    const opened: string[] = [];
    const gate = Promise.withResolvers<void>();
    const kernel = {
      lanes: { open: async (key: string) => { opened.push(key); await gate.promise; } },
      reopenDrivenPane: async (key: string) => { opened.push(key); return true; },
    } as unknown as KernelContext;
    onTestFinished(() => { clearAutoAdopt(kernel); gate.resolve(); link.close(1001, 'done'); db.close(); });
    const busy = Array.from({ length: AUTO_ADOPT_MAX_CONCURRENT }, (_, i) => entry(i));
    const driven = inPane(7), manual = inPane(8);
    const row = host.pin('worker', '@box-a/claude', host.machine('box-a')!);
    host.setBinding(row.bid, { nativeId: driven.nativeId });
    link.connect(hello({ observed: busy, observedRev: 1 }));
    reconcileAutoAdopt(kernel, host);
    expect(opened).toHaveLength(busy.length);
    host.observed(link, { t: 'observed', rev: 2, list: [driven, manual] });
    reconcileAutoAdopt(kernel, host);
    // No reconciliation between the update and freeing the slots. Drain must recheck both queues.
    host.observed(link, { t: 'observed', rev: 3, list: [driven, manual].map((e) => ({ ...e, herdrStale: true })) });
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(opened).toHaveLength(busy.length);
    for (const list of [
      [driven, manual].map((e) => ({ ...e, conversationId: entry(9).nativeId })),
      [driven, manual].flatMap((e) => [e, { ...e, ref: `${e.ref}_other`, where: { ...e.where, server: 'default' } }]),
      [driven, { ...manual, where: driven.where }],
      [driven, { ...manual, ref: driven.ref }],
    ]) {
      host.observed(link, { t: 'observed', rev: 4, list });
      reconcileAutoAdopt(kernel, host);
      expect(opened).toHaveLength(busy.length);
    }
    host.observed(link, { t: 'observed', rev: 5, list: [driven, manual] });
    reconcileAutoAdopt(kernel, host);
    expect(opened.slice(busy.length)).toEqual(['worker', expect.any(String)]);
    expect(host.observeRows()).toHaveLength(busy.length + 1);
  });

  it('a hello without a list (unknown) keeps the stored list, marked stale; the next list replaces it', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const first = new FakeLink(h.host, machineId);
    first.connect(hello({ observed: [entry(1), entry(2), entry(3)], observedRev: 4 }));
    expect(h.host.observedLists()).toHaveLength(3);
    expect(h.host.observedLists()[0]!.stale).toBeUndefined();
    first.close(1001, 'executor restarted');

    // The restarted executor has not listed its terminal agents yet.
    const second = new FakeLink(h.host, machineId);
    second.connect(hello({ observedState: 'unknown' }));
    const kept = h.host.observedLists();
    expect(kept).toHaveLength(3);
    expect(kept[0]!.stale).toMatchObject({ since: expect.any(Number), reason: expect.stringContaining('not listed') });
    expect(kept[0]!.rev).toBe(4);
    const json = formatObservedJson(kept);
    expect(json.entries[0]!.stale).toMatchObject({ since: expect.any(Number) });

    // Its first good scan.
    h.host.observed(second, { t: 'observed', rev: 1, list: [entry(1)], scannedAt: 1234 });
    const now = h.host.observedLists();
    expect(now).toHaveLength(1);
    expect(now[0]!.stale).toBeUndefined();
    expect(now[0]!.scannedAt).toBe(1234);
    expect(formatObservedJson(now).entries[0]).toMatchObject({ stale: null, scannedAt: 1234, herdrStale: false });
  });

  it('a frame marked stale keeps its entries and says since when and why; an executor that observes nothing still clears the list', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ observed: [entry(1), entry(2)], observedRev: 2 }));
    h.host.observed(link, { t: 'observed', rev: 2, list: [entry(1), entry(2)], scannedAt: 1000, stale: { since: 5000, reason: 'ps did not answer within 5000 ms' } });
    const lists = h.host.observedLists();
    expect(lists).toHaveLength(2);
    expect(lists[0]).toMatchObject({ scannedAt: 1000, stale: { since: 5000, reason: 'ps did not answer within 5000 ms' } });
    expect(formatObservedJson(lists).entries[0]).toMatchObject({ scannedAt: 1000, stale: { since: 5000, reason: 'ps did not answer within 5000 ms' } });
    link.close(1001, 'gone');

    // Observation off (or an older executor): no list, not unknown: it has no terminal agents.
    const again = new FakeLink(h.host, machineId);
    again.connect(hello({}));
    expect(h.host.observedLists()).toHaveLength(0);
  });
});
