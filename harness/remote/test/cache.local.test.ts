import { describe, expect, it } from 'vitest';
import { placementMachines } from '../src/feature.js';
import { FakeLink, enrolled, hello, newHost } from './helpers.js';

/**
 * Regression for the placement read-model cache: the machines list and every session placement
 * used to re-run the full observed aggregation (two table scans plus every machine's JSON parse)
 * and the enrollment list (a query per machine) on every call. Under a fleet with many executors
 * and a busy daemon that saturated the Node main thread, stalled WS pings and dropped the hub
 * link. The caches must stay transparent: writes invalidate them and the live flag is overlaid.
 */
describe('placement read-model cache', () => {
  const A = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
  const entry = {
    ref: 'd_aaaaaaaaaa',
    harness: 'observe-claude',
    kind: 'claude-code' as const,
    nativeId: A,
    bound: true,
    live: true,
    startedAt: 1,
    where: { mux: 'herdr' as const, server: 'default', pane: 'w1:p1' },
    state: 'idle' as const,
    input: 'none',
  };

  it('serves the cached aggregate but keeps the live flag and write invalidation fresh', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const link = new FakeLink(h.host, machineId);
    link.connect(hello({ observed: [entry], observedRev: 1 }));

    const first = h.host.observedLists();
    const second = h.host.observedLists();
    expect(second).toEqual(first);
    expect(second[0]?.nativeId).toBe(A);
    // The link is live after connect; the flag is read from the link map on every read.
    expect(second[0]?.machineLive).toBe(true);

    // A refusal write invalidates the snapshot: the next read carries the adopt error.
    h.host.recordAdoptError(machineId, A, 'limit_reached', 'too busy');
    const afterError = h.host.observedLists();
    expect(afterError[0]?.adoptError).toEqual({ code: 'limit_reached', message: 'too busy' });
    // Clearing the error invalidates again.
    h.host.clearAdoptError(machineId, A);
    expect(h.host.observedLists()[0]?.adoptError).toBeUndefined();

    // The machine placement view stays correct through repeated cached reads.
    const p1 = placementMachines(h.host);
    const p2 = placementMachines(h.host);
    expect(p1).toEqual(p2);
    expect(p1[0]?.name).toBe('box-a');
    expect(p1[0]?.state).toBe('ready');
    expect(p1[0]?.observed).toHaveLength(1);
  });

  it('memoizes enrollment.list until invalidated by a write', async () => {
    const h = newHost();
    await enrolled(h.host, 'box-a');
    const l1 = h.host.enroll.list();
    const l2 = h.host.enroll.list();
    expect(l2).toBe(l1);
    expect(l1.map((m) => m.name)).toEqual(['box-a']);

    h.host.enroll.invalidateList();
    const l3 = h.host.enroll.list();
    expect(l3).not.toBe(l1);
    expect(l3).toEqual(l1);

    // A real enrollment write drops the memo itself.
    h.host.enroll.revoke('box-a', 'test');
    expect(h.host.enroll.list()[0]?.state).toBe('revoked');
  });
});
