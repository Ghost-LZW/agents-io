import { describe, expect, it } from 'vitest';
import type { ExecObserved, KernelContext } from '@agents-io/protocol';
import { placementMachines } from '../src/feature.js';
import { clearAutoAdopt, formatObservedJson, reconcileAutoAdopt } from '../src/observe.js';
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
